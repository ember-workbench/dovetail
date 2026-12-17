# frozen_string_literal: true

require "net/http"
require "puma"
require "socket"
require "websocket/driver"

# Serves `Dovetail::Rails.app` on a real Puma server, on a free port, for one spec.
class EndpointServer
  attr_reader :port

  def initialize
    app = Dovetail::Rails.app
    @puma = Puma::Server.new(->(env) { app.call(env) }, nil, min_threads: 1, max_threads: 4)
    @port = @puma.add_tcp_listener("127.0.0.1", 0).addr[1]
    @puma.run
  end

  def stop = @puma.stop(true)

  def uri(path) = URI("http://127.0.0.1:#{@port}#{path}")
end

# A WebSocket client on a plain TCP socket. It keeps each text frame and the close.
class SocketClient
  attr_reader :url, :closed
  # Each byte that the server sent.
  attr_reader :raw

  def initialize(port, path = "/ws")
    @url = "ws://127.0.0.1:#{port}#{path}"
    @io = TCPSocket.new("127.0.0.1", port)
    @raw = String.new(encoding: Encoding::BINARY)
    @frames = Queue.new
    @closed = Queue.new
    @pings = Queue.new
    @driver = WebSocket::Driver.client(self)
    @driver.on(:message) { |event| @frames << JSON.parse(event.data) }
    @driver.on(:close) { |event| @closed << [event.code, event.reason] }
    @driver.on(:ping) { |event| @pings << event.data }
    opened = Queue.new
    @driver.on(:open) { opened << true }
    @driver.start
    @reader = Thread.new { read }
    opened.pop(timeout: 5) or raise "the WebSocket did not open"
  end

  def write(bytes) = @io.write(bytes)
  def send(message) = @driver.text(message.is_a?(String) ? message : JSON.generate(message))
  def send_binary(bytes) = @driver.binary(bytes)
  def close(code = 1000, reason = "") = @driver.close(reason, code)
  def next_frame = @frames.pop(timeout: 5)
  def next_close = @closed.pop(timeout: 5)
  def next_ping = @pings.pop(timeout: 5)

  # Stops the answers of the driver, as a dead client: it reads no byte from now on.
  def freeze_reads = @reader.kill

  def drop = @io.close

  private

  def read
    loop do
      data = @io.readpartial(4096)
      @raw << data
      @driver.parse(data)
    end
  rescue IOError, SystemCallError
    @closed << [1006, "the socket closed"]
  end
end

# An SSE client on a plain TCP socket. It keeps each event of the stream.
class StreamClient
  attr_reader :status, :headers, :connection

  def initialize(port, headers = {})
    @port = port
    @sent = headers
    @io = TCPSocket.new("127.0.0.1", port)
    lines = headers.map { |name, value| "#{name}: #{value}\r\n" }.join
    @io.write("GET /sse HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/event-stream\r\n#{lines}\r\n")
    @status = @io.gets.split[1].to_i
    @headers = {}
    while (line = @io.gets.chomp) != ""
      name, value = line.split(": ", 2)
      @headers[name.downcase] = value
    end
    @events = Queue.new
    @reader = Thread.new { read }
    return unless @status == 200

    @connection = JSON.parse(next_event.fetch(:data)).fetch("connection")
  end

  def next_event = @events.pop(timeout: 5)
  def next_frame = JSON.parse(next_event.fetch(:data))

  # Sends one frame in a POST. Gives the HTTP status.
  def post(message, connection: @connection, headers: @sent)
    body = message.is_a?(String) ? message : JSON.generate(message)
    request = Net::HTTP::Post.new("/sse", { "Dovetail-Connection" => connection }.merge(headers))
    request.body = body
    Net::HTTP.start("127.0.0.1", @port) { |http| http.request(request) }.code.to_i
  end

  def drop = @io.close

  private

  def read
    block = +""
    while (line = @io.gets)
      if line.chomp.empty?
        event = block.lines.to_h { |entry| entry.chomp.split(": ", 2) }
        @events << { event: event["event"] || "message", data: event["data"], comment: block.start_with?(":") }
        block = +""
      else
        block << line
      end
    end
    @events << { event: "end" }
  rescue IOError, SystemCallError
    @events << { event: "end" }
  end
end
