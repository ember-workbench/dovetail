# frozen_string_literal: true

require_relative "../../support/endpoint_server"

HELLO = { "type" => "hello", "versions" => [1] }.freeze

RSpec.describe Dovetail::Rails::App do
  let(:web) { EndpointServer.new }
  let(:clients) { [] }

  after do
    clients.each do |client|
      client.drop
    rescue IOError
      nil
    end
    web.stop
    Dovetail::Rails.reset!
  end

  def socket(path = "/ws") = SocketClient.new(web.port, path).tap { |client| clients << client }
  def stream(headers = {}) = StreamClient.new(web.port, headers).tap { |client| clients << client }

  def configure(limits = {}, &block)
    Dovetail::Rails.reset!
    Dovetail::Rails.configure do |config|
      config.fanout = Dovetail::LocalFanout.new
      config.limits = limits
      block&.call(config)
    end
  end

  # Waits for a condition that another thread makes true.
  def eventually(seconds = 5)
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + seconds
    sleep 0.01 until yield || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
    expect(yield).to be_truthy
  end

  describe "GET /ws" do
    it "speaks the protocol, and answers a frame that is not valid with an error" do
      client = socket
      client.send(HELLO)
      expect(client.next_frame).to include("type" => "welcome", "version" => 1)
      client.send('{"type":"join"}')
      expect(client.next_frame).to include("type" => "error", "code" => "invalid-message")
    end

    it "answers a binary frame with an error" do
      client = socket
      client.send_binary([1, 2, 3])
      expect(client.next_frame).to include("type" => "error", "code" => "invalid-message")
    end

    it "relays a write to the other members of the room, and not to the sender" do
      a = socket
      b = socket
      [a, b].each do |client|
        client.send(HELLO)
        client.next_frame
        client.send("type" => "join", "id" => "j", "room" => "note:1")
        expect(client.next_frame).to include("type" => "ack", "ref" => "j")
      end
      op = { "op" => "upsert", "document" => { "data" => { "type" => "note", "id" => "1" } } }
      a.send("type" => "write", "id" => "w", "room" => "note:1", "op" => op)
      expect(a.next_frame).to include("type" => "ack", "ref" => "w")
      expect(b.next_frame).to include("type" => "feed", "room" => "note:1")
    end

    it "closes with the code of the server, as 1002 for a version that it does not speak" do
      client = socket
      client.send("type" => "hello", "versions" => [99])
      expect(client.next_frame).to include("type" => "error", "code" => "unsupported-version")
      expect(client.next_close).to eq([1002, "unsupported version"])
    end

    it "ends the session when the client closes" do
      ended = Queue.new
      configure { |config| config.on_session_end = ->(info) { ended << info } }
      client = socket
      client.send(HELLO)
      client.next_frame
      client.close(1000, "bye")
      expect(client.next_close).to eq([1000, "bye"])
      expect(ended.pop(timeout: 5)).to include(rooms: [])
      eventually { Dovetail::Rails.hub.size.zero? }
    end

    it "ends the session when the socket drops" do
      ended = Queue.new
      configure { |config| config.on_session_end = ->(info) { ended << info } }
      client = socket
      client.send(HELLO)
      client.next_frame
      client.drop
      expect(ended.pop(timeout: 5)).to include(rooms: [])
    end

    it "closes a socket with 1009 when a frame is over max_message_bytes" do
      configure(max_message_bytes: 1000)
      client = socket
      client.send("x" * 2000)
      expect(client.next_close.first).to eq(1009)
    end

    it "closes a new socket with 1013 over max_connections" do
      configure(max_connections: 1)
      socket
      refused = socket
      refused.next_close
      # The client driver of this spec reports 1002 for the code 1013, so read the close frame.
      reason = "too many connections"
      expect(refused.raw).to end_with([0x88, reason.bytesize + 2, 1013].pack("CCn") + reason)
    end

    it "closes a socket with 1008 when it sends no hello in time" do
      configure(hello_timeout_ms: 50)
      expect(socket.next_close).to eq([1008, "no hello"])
    end

    it "does not wait for a slow authenticate hook on the reactor, and keeps a hello that arrived in time" do
      configure(hello_timeout_ms: 50) do |config|
        config.on_warning = ->(_message) {}
        config.authenticate = lambda do |token|
          sleep 2.5 if token == "slow"
          { "id" => token }
        end
      end
      slow = socket
      quick = socket
      slow.send(HELLO.merge("token" => "slow"))
      quick.send(HELLO.merge("token" => "quick"))
      expect(quick.next_frame).to include("type" => "welcome")
      # The check for silent sockets ran by now. The reactor must still read the other socket.
      sleep 1.5
      asked = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      quick.send("type" => "ping", "id" => "p1")
      expect(quick.next_frame).to include("type" => "pong")
      expect(Process.clock_gettime(Process::CLOCK_MONOTONIC) - asked).to be < 0.5
      expect(slow.next_frame).to include("type" => "welcome")
      slow.send("type" => "ping", "id" => "p2")
      expect(slow.next_frame).to include("type" => "pong")
    end

    it "pings each socket, and ends a socket that does not answer" do
      configure(ping_ms: 100)
      alive = socket
      dead = socket
      dead.freeze_reads
      expect(alive.next_ping).to eq("")
      eventually { Dovetail::Rails.hub.size == 1 }
      alive.send(HELLO)
      expect(alive.next_frame).to include("type" => "welcome")
    end

    it "ends a connection that does not read over max_buffered_bytes" do
      configure(max_buffered_bytes: 100_000)
      client = socket
      client.send(HELLO)
      client.next_frame
      client.send("type" => "join", "id" => "j", "room" => "note:1")
      client.next_frame
      client.freeze_reads
      title = "t" * 50_000
      200.times do |i|
        Dovetail::Rails.server.publish("note:1", { "data" => { "type" => "note", "id" => i.to_s,
                                                               "attributes" => { "title" => title } } })
      end
      eventually { Dovetail::Rails.hub.size.zero? }
    end

    it "closes the socket of a client that ends the connection but does not read" do
      stub_const("Dovetail::Rails::Endpoints::Connection::LINGER", 0.3)
      client = socket
      client.send(HELLO)
      client.next_frame
      client.send("type" => "join", "id" => "j", "room" => "note:1")
      client.next_frame
      io = Dovetail::Rails.hub.instance_variable_get(:@connections).first.io
      client.freeze_reads
      # More than the buffers of the socket, and less than max_buffered_bytes.
      70.times do |i|
        Dovetail::Rails.server.publish("note:1", { "data" => { "type" => "note", "id" => i.to_s,
                                                               "attributes" => { "title" => "t" * 100_000 } } })
      end
      client.close
      eventually { Dovetail::Rails.hub.size.zero? }
      eventually { io.closed? }
    end

    it "answers 426 to a request that is not a WebSocket upgrade" do
      expect(Net::HTTP.get_response(web.uri("/ws")).code).to eq("426")
    end
  end

  describe "GET /sse and POST /sse" do
    it "opens a stream with a connection id, and takes frames by POST" do
      client = stream
      expect(client.status).to eq(200)
      expect(client.headers["content-type"]).to eq("text/event-stream")
      expect(client.connection).to match(/\A\h{8}-\h{4}-\h{4}-\h{4}-\h{12}\z/)
      expect(client.post(HELLO)).to eq(202)
      expect(client.next_frame).to include("type" => "welcome", "version" => 1)
      expect(client.post('{"type":"join"}')).to eq(202)
      expect(client.next_frame).to include("type" => "error", "code" => "invalid-message")
    end

    it "answers 404 to a POST for a stream that it does not have" do
      expect(stream.post(HELLO, connection: "none")).to eq(404)
    end

    it "needs the Authorization header of the stream on each POST" do
      client = stream("Authorization" => "Bearer one")
      expect(client.post(HELLO, headers: { "Authorization" => "Bearer two" })).to eq(403)
      expect(client.post(HELLO, headers: {})).to eq(403)
      expect(client.post(HELLO)).to eq(202)
      expect(client.next_frame).to include("type" => "welcome")
    end

    it "refuses a POST that is larger than the message limit" do
      configure(max_message_bytes: 1000)
      expect(stream.post("x" * 2000)).to eq(413)
    end

    it "answers 503 to a new stream over max_connections" do
      configure(max_connections: 1)
      stream
      expect(stream.status).to eq(503)
    end

    it "ends the stream when the server closes the session" do
      client = stream
      client.post({ "type" => "hello", "versions" => [99] })
      expect(client.next_frame).to include("type" => "error", "code" => "unsupported-version")
      expect(client.next_event).to eq({ event: "end" })
    end

    it "ends the session when the client stops the stream" do
      ended = Queue.new
      configure { |config| config.on_session_end = ->(info) { ended << info } }
      client = stream
      client.post(HELLO)
      client.next_frame
      client.drop
      expect(ended.pop(timeout: 5)).to include(rooms: [])
      eventually { Dovetail::Rails.hub.size.zero? }
    end

    it "runs the frames of one stream in order" do
      client = stream
      client.post(HELLO)
      client.next_frame
      20.times { |i| client.post({ "type" => "ping", "id" => "p#{i}" }) }
      expect(Array.new(20) { client.next_frame["ref"] }).to eq(Array.new(20) { |i| "p#{i}" })
    end
  end

  # With a pubsub adapter that reaches each process (as Redis), a POST can arrive in a process
  # that does not have the stream. The async adapter of the specs carries the frames too.
  describe "POST /sse with a pubsub adapter for more than one process" do
    before { Dovetail::Rails.hub.instance_variable_set(:@shared, true) }

    it "sends each frame through the pubsub, and keeps the order of the frames" do
      allow(ActionCable.server.pubsub).to receive(:broadcast).and_call_original
      client = stream
      expect(client.post(HELLO)).to eq(202)
      expect(client.next_frame).to include("type" => "welcome")
      20.times { |i| client.post({ "type" => "ping", "id" => "p#{i}" }) }
      expect(Array.new(20) { client.next_frame["ref"] }).to eq(Array.new(20) { |i| "p#{i}" })
      expect(ActionCable.server.pubsub).to have_received(:broadcast).with("dovetail:sse", anything).exactly(21).times
    end

    it "answers a POST with bytes that are not UTF-8 with an error on the stream" do
      client = stream
      expect(client.post(HELLO)).to eq(202)
      client.next_frame
      expect(client.post("{\"type\":\"ping\",\"id\":\"\xff\"}".b)).to eq(202)
      expect(client.next_frame).to include("type" => "error", "code" => "invalid-message")
    end

    it "answers 202 for a stream that this process does not have: another process can have it" do
      expect(stream.post(HELLO, connection: "none")).to eq(202)
    end

    it "ends the stream when a POST has another Authorization header, and sends no token" do
      sent = []
      allow(ActionCable.server.pubsub).to receive(:broadcast).and_wrap_original do |original, name, raw|
        sent << raw
        original.call(name, raw)
      end
      client = stream("Authorization" => "Bearer one")
      expect(client.post(HELLO, headers: { "Authorization" => "Bearer two" })).to eq(202)
      expect(client.next_event).to eq({ event: "end" })
      expect(sent.join).not_to include("Bearer", "one", "two")
    end

    it "listens to the pubsub only while the process has a stream" do
      pubsub = ActionCable.server.pubsub
      allow(pubsub).to receive(:subscribe).and_call_original
      ended = []
      allow(pubsub).to receive(:unsubscribe).and_wrap_original do |original, name, callback|
        original.call(name, callback)
        ended << name
      end
      first = stream
      second = stream
      first.drop
      second.drop
      eventually { Dovetail::Rails.hub.size.zero? && ended.any? }
      expect(ended).to eq(["dovetail:sse"])
      expect(pubsub).to have_received(:subscribe).with("dovetail:sse", anything).once
    end
  end

  describe "the notification endpoints" do
    it "serves them under /notifications, as the Node server" do
      configure { |config| config.authenticate = ->(token) { { "id" => token } } }
      Dovetail::Rails.notify("u1", verb: "commented", actor: { "type" => "user", "id" => "u2" },
                                   target: { "type" => "note", "id" => "1" })
      request = Net::HTTP::Get.new("/notifications?filter=unread", { "Authorization" => "Bearer u1" })
      response = Net::HTTP.start("127.0.0.1", web.port) { |http| http.request(request) }
      expect(response.code).to eq("200")
      expect(JSON.parse(response.body).dig("meta", "unread")).to eq(1)
      request = Net::HTTP::Post.new("/notifications/read-all", { "Authorization" => "Bearer u1" })
      response = Net::HTTP.start("127.0.0.1", web.port) { |http| http.request(request) }
      expect(JSON.parse(response.body)).to eq({ "meta" => { "updated" => 1 } })
    end

    it "answers 404 to another path" do
      expect(Net::HTTP.get_response(web.uri("/other")).code).to eq("404")
      expect(Net::HTTP.get_response(web.uri("/notifications-more")).code).to eq("404")
    end
  end
end
