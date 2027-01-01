# frozen_string_literal: true

require "action_cable/channel/test_case"

# A worker pool that runs each job at once, on the calling thread.
module InlinePool
  def self.async_invoke(receiver, method, *, **) = receiver.public_send(method, *)
end

RSpec.describe Dovetail::Channel do
  def subscribe
    connection = ActionCable::Channel::ConnectionStub.new
    channel = described_class.new(connection, "{}", {})
    channel.singleton_class.include(ActionCable::Channel::ChannelStub)
    channel.subscribe_to_channel
    [channel, connection]
  end

  def frames(connection) = connection.transmissions.filter_map { |t| t["message"] && JSON.parse(t["message"]["frame"]) }

  before { Dovetail::Rails.reset! }

  # A channel with real streams. `pubsub` keeps the success callback of each subscription, and
  # calls it only when the spec says so.
  def live_subscribe
    subscriptions = []
    allow(ActionCable.server.pubsub).to receive(:subscribe) { |*, on_success| subscriptions << on_success }
    allow(ActionCable.server.pubsub).to receive(:unsubscribe)
    connection = ActionCable::Channel::ConnectionStub.new
    # The stub has no worker pool, so the work runs at once.
    connection.define_singleton_method(:worker_pool) { InlinePool }
    channel = described_class.new(connection, "{}", {})
    channel.subscribe_to_channel
    [channel, connection, subscriptions]
  end

  it "speaks the protocol in the string field `frame`, and streams each joined room" do
    channel, connection, subscriptions = live_subscribe
    channel.receive({ "frame" => '{"type":"hello","versions":[1]}' })
    channel.receive({ "frame" => '{"type":"join","id":"j1","room":"note:1"}' })
    subscriptions.each(&:call)
    expect(frames(connection).map { |f| f["type"] }).to eq(%w[welcome ack])
    expect(channel.__send__(:streams).keys).to eq(["dovetail:note:1"])
  ensure
    channel&.unsubscribe_from_channel
  end

  it "acks a join only when the stream of the room is live, so the member gets each broadcast" do
    channel, connection, subscriptions = live_subscribe
    channel.receive({ "frame" => '{"type":"hello","versions":[1]}' })
    channel.receive({ "frame" => '{"type":"join","id":"j1","room":"note:1"}' })
    expect(subscriptions.size).to eq(1)
    expect(frames(connection).map { |f| f["type"] }).to eq(%w[welcome])
    subscriptions.each(&:call)
    expect(frames(connection).map { |f| f["type"] }).to eq(%w[welcome ack])
  ensure
    channel&.unsubscribe_from_channel
  end

  it "streams a room one time for two joins, and acks each join when the stream is live" do
    channel, connection, subscriptions = live_subscribe
    channel.receive({ "frame" => '{"type":"hello","versions":[1]}' })
    %w[j1 j2].each { |id| channel.receive({ "frame" => %({"type":"join","id":"#{id}","room":"note:1"}) }) }
    expect(subscriptions.size).to eq(1)
    expect(frames(connection).map { |f| f["ref"] }).to eq([nil])
    subscriptions.each(&:call)
    channel.receive({ "frame" => '{"type":"join","id":"j3","room":"note:1"}' })
    expect(subscriptions.size).to eq(1)
    expect(frames(connection).map { |f| f["ref"] }).to eq([nil, "j1", "j2", "j3"])
    channel.receive({ "frame" => '{"type":"leave","id":"l","room":"note:1"}' })
    expect(ActionCable.server.pubsub).to have_received(:unsubscribe).once
    channel.receive({ "frame" => '{"type":"join","id":"j4","room":"note:1"}' })
    expect(subscriptions.size).to eq(2)
    expect(frames(connection).last).to include("ref" => "l")
    subscriptions.last.call
    expect(frames(connection).last).to include("ref" => "j4")
  ensure
    channel&.unsubscribe_from_channel
  end

  it "sends a change that comes during the read of a snapshot after the snapshot" do
    channel, connection, subscriptions = live_subscribe
    lock = { "type" => "lock", "id" => "a" }
    Dovetail::Rails.server.snapshot do |room, _user|
      # The block read the lock, and then the lock ended before the snapshot went out.
      ended = { "type" => "feed", "room" => room, "cursor" => "c1", "ops" => [{ "op" => "delete", "ref" => lock }] }
      channel.__send__(:streams)["dovetail:#{room}"].call(JSON.generate({ "frame" => JSON.generate(ended) }))
      [{ "data" => lock }]
    end
    channel.receive({ "frame" => '{"type":"hello","versions":[1]}' })
    channel.receive({ "frame" => '{"type":"join","id":"j","room":"lock:1"}' })
    subscriptions.each(&:call)
    expect(frames(connection).last(2).map { |frame| frame["ops"].first["op"] }).to eq(%w[upsert delete])
  ensure
    channel&.unsubscribe_from_channel
  end

  it "subscribes again at the next join when the pubsub adapter failed" do
    channel, connection, subscriptions = live_subscribe
    channel.receive({ "frame" => '{"type":"hello","versions":[1]}' })
    allow(ActionCable.server.pubsub).to receive(:subscribe).and_raise("the adapter is down")
    channel.receive({ "frame" => '{"type":"join","id":"j1","room":"note:1"}' })
    expect(frames(connection).last).to include("ref" => "j1", "code" => "internal")
    expect(channel.__send__(:streams)).to be_empty
    allow(ActionCable.server.pubsub).to receive(:subscribe) { |*, on_success| subscriptions << on_success }
    channel.receive({ "frame" => '{"type":"join","id":"j2","room":"note:1"}' })
    subscriptions.each(&:call)
    expect(frames(connection).last).to include("type" => "ack", "ref" => "j2")
  ensure
    channel&.unsubscribe_from_channel
  end

  it "has `receive` as its only action, so a client cannot call the callbacks or the sink" do
    expect(described_class.action_methods).to eq(Set["receive"])
  end

  context "with numbered frames (R6)" do
    before { Dovetail::Rails.configure { |c| c.fanout = Dovetail::LocalFanout.new } }

    def numbered(channel, seq, message) = channel.receive({ "frame" => JSON.generate(message), "seq" => seq })

    it "runs the frames of a connection in the order of their numbers" do
      channel, connection = subscribe
      numbered(channel, 1, { "type" => "hello", "versions" => [1] })
      numbered(channel, 2, { "type" => "join", "id" => "j1", "room" => "n" })
      # The pool ran the join (4) before the leave (3).
      numbered(channel, 4, { "type" => "join", "id" => "j2", "room" => "n" })
      expect(frames(connection).map { |f| f["ref"] }).to eq([nil, "j1"])
      numbered(channel, 3, { "type" => "leave", "id" => "l1", "room" => "n" })
      expect(frames(connection).map { |f| f["ref"] }).to eq([nil, "j1", "l1", "j2"])
    end

    it "ends the session when too many frames wait for a missing number" do
      channel, connection = subscribe
      numbered(channel, 1, { "type" => "hello", "versions" => [1] })
      (3..(Dovetail::Channel::MAX_WAITING + 3)).each { |seq| numbered(channel, seq, { "type" => "ping", "id" => "p#{seq}" }) }
      expect(frames(connection).last).to include("type" => "error", "code" => "rate-limited")
      numbered(channel, 2, { "type" => "ping", "id" => "p2" })
      expect(frames(connection).last).to include("code" => "rate-limited")
    end
  end

  it "does not write the hello token to the log (S10)" do
    channel, connection = subscribe
    log = StringIO.new
    logger = ActiveSupport::Logger.new(log)
    logger.level = :debug
    allow(connection).to receive(:logger).and_return(logger)
    channel.perform_action("action" => "receive", "frame" => '{"type":"hello","versions":[1],"token":"secret-t0ken"}')
    expect(frames(connection).last).to include("type" => "welcome")
    expect(log.string).to include("Dovetail::Channel#receive")
    expect(log.string).not_to include("secret-t0ken")
  end

  it "sweeps the awareness states once per process, not once per subscription (S15)" do
    expect(described_class.periodic_timers).to be_empty
    server = Dovetail::Rails.server
    sweeper = Dovetail::Rails.sweeper
    expect(sweeper).to be_running
    subscribe
    subscribe
    expect(Dovetail::Rails.server).to be(server)
    expect(Dovetail::Rails.sweeper).to be(sweeper)
    Dovetail::Rails.reset!
    expect(sweeper).not_to be_running
  end

  it "answers data with no frame string with an invalid-message error" do
    channel, connection = subscribe
    channel.receive({ "frame" => { "type" => "hello" } })
    expect(frames(connection).last).to include("type" => "error", "code" => "invalid-message")
  end
end
