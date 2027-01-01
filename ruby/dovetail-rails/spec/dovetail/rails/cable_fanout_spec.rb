# frozen_string_literal: true

RSpec.describe Dovetail::Rails::CableFanout do
  subject(:fanout) { described_class.new }

  # A session with a sink that has no channel, as a session of the WebSocket endpoint.
  let(:wire) { Wire.new }
  let(:session) do
    Struct.new(:id, :sink) { def send_frame(text) = sink.send_text(text) }.new("s-1", wire)
  end

  # Waits for the pubsub thread.
  def eventually
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 5
    sleep 0.01 until yield || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
    expect(yield).to be_truthy
  end

  it "broadcasts each frame on the stream of the room, with the session to skip" do
    allow(ActionCable.server).to receive(:broadcast)
    fanout.deliver("note:1", { "type" => "pong", "ref" => "p" }, except: "s-1")
    expect(ActionCable.server).to have_received(:broadcast)
      .with("dovetail:note:1", { "frame" => '{"type":"pong","ref":"p"}', "except" => "s-1" })
  end

  it "subscribes a session with no channel to the pubsub, and calls the block when it is live" do
    live = false
    fanout.join(session, "note:1") { live = true }
    expect(live).to be(true)
    fanout.deliver("note:1", { "type" => "pong", "ref" => "p" })
    eventually { wire.frames.any? }
    expect(wire.frames).to eq([{ "type" => "pong", "ref" => "p" }])
  ensure
    fanout.leave(session, "note:1")
  end

  it "sends a change that comes during the read of a snapshot after the snapshot" do
    lock = { "type" => "lock", "id" => "a" }
    server = Dovetail::Server.new(fanout: fanout)
    server.snapshot do |room, _user|
      # The block read the lock, and then the lock ended before the snapshot went out.
      server.remove(room, lock)
      sleep 0.1
      [{ "data" => lock }]
    end
    member = server.connect(wire)
    member.receive('{"type":"hello","versions":[1]}')
    member.receive('{"type":"join","id":"j","room":"lock:1"}')
    eventually { wire.frames.size == 4 }
    expect(wire.frames.last(2).map { |frame| frame["ops"].first["op"] }).to eq(%w[upsert delete])
  ensure
    member&.closed
  end

  it "skips the frames of the own session" do
    fanout.join(session, "note:1") { nil }
    fanout.deliver("note:1", { "type" => "pong", "ref" => "own" }, except: "s-1")
    fanout.deliver("note:1", { "type" => "pong", "ref" => "other" }, except: "s-2")
    eventually { wire.frames.any? }
    expect(wire.frames).to eq([{ "type" => "pong", "ref" => "other" }])
  ensure
    fanout.leave(session, "note:1")
  end

  it "subscribes one time for two joins of a room" do
    allow(ActionCable.server.pubsub).to receive(:subscribe).and_call_original
    calls = 0
    2.times { fanout.join(session, "note:1") { calls += 1 } }
    expect(calls).to eq(2)
    expect(ActionCable.server.pubsub).to have_received(:subscribe).once
  ensure
    fanout.leave(session, "note:1")
  end

  it "stops the frames after the leave" do
    fanout.join(session, "note:1") { nil }
    fanout.leave(session, "note:1")
    fanout.join(session, "note:2") { nil }
    fanout.deliver("note:1", { "type" => "pong", "ref" => "gone" })
    fanout.deliver("note:2", { "type" => "pong", "ref" => "here" })
    eventually { wire.frames.any? }
    expect(wire.frames).to eq([{ "type" => "pong", "ref" => "here" }])
  ensure
    fanout.leave(session, "note:2")
  end

  it "refuses the join when the pubsub adapter does not confirm the subscription" do
    stub_const("#{described_class}::SUBSCRIBE_TIMEOUT", 0.05)
    allow(ActionCable.server.pubsub).to receive_messages(subscribe: nil, unsubscribe: nil)
    expect { fanout.join(session, "note:1") { nil } }.to raise_error(/did not confirm/)
    expect(ActionCable.server.pubsub).to have_received(:unsubscribe)
  end

  it "subscribes again at the next join when the pubsub adapter failed" do
    failures = 1
    allow(ActionCable.server.pubsub).to receive(:subscribe).and_wrap_original do |original, *args|
      raise "the adapter is down" if (failures -= 1) >= 0

      original.call(*args)
    end
    expect { fanout.join(session, "note:1") { nil } }.to raise_error("the adapter is down")
    fanout.join(session, "note:1") { nil }
    fanout.deliver("note:1", { "type" => "pong", "ref" => "p" })
    eventually { wire.frames.any? }
    expect(wire.frames.size).to eq(1)
  ensure
    fanout.leave(session, "note:1")
  end

  it "streams a session of a channel through its channel" do
    sink = instance_double(Dovetail::Channel::Sink, stream_room: nil, stop_room: nil)
    cable = Struct.new(:id, :sink).new("s-2", sink)
    allow(ActionCable.server.pubsub).to receive(:subscribe)
    fanout.join(cable, "note:1") { nil }
    fanout.leave(cable, "note:1")
    expect(ActionCable.server.pubsub).not_to have_received(:subscribe)
    expect(sink).to have_received(:stream_room).with("note:1")
    expect(sink).to have_received(:stop_room).with("note:1")
  end
end
