# frozen_string_literal: true

RSpec.describe Dovetail::Rails::Endpoints::Reactor do
  subject(:reactor) { described_class.new }

  after { reactor.stop }

  it "calls a timer again and again, and a delay one time" do
    calls = Queue.new
    reactor.after(0.05) { calls << :after }
    reactor.every(0.05) { calls << :every }
    seen = Array.new(5) { calls.pop(timeout: 5) }
    expect(seen.tally).to eq({ after: 1, every: 4 })
  end

  it "goes on after a timer that raises, and reports the error" do
    errors = []
    Dovetail::Rails::Endpoints.on_error = ->(error) { errors << error.message }
    calls = Queue.new
    reactor.after(0) { raise "one bad timer" }
    reactor.after(0) { calls << :next }
    expect(calls.pop(timeout: 5)).to eq(:next)
    expect(errors).to eq(["one bad timer"])
  ensure
    Dovetail::Rails::Endpoints.on_error = nil
  end
end
