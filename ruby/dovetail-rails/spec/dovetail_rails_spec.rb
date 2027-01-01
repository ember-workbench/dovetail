# frozen_string_literal: true

RSpec.describe Dovetail::Rails do
  it "has a Railtie, so a Rails app loads it" do
    expect(Dovetail::Rails::Railtie.superclass).to eq(Rails::Railtie)
  end

  it "makes one server from the configuration" do
    hook = ->(_user, room, _action) { room != "secret" }
    described_class.configure { |c| c.authorize = hook }
    expect(described_class.server).to be_a(Dovetail::Server)
    first = described_class.server
    expect(described_class.server).to be(first)
  end

  it "makes one server when two threads ask at the same time" do
    allow(Dovetail::Server).to receive(:new).and_wrap_original do |original, *args, **options|
      sleep 0.05
      original.call(*args, **options)
    end
    servers = Array.new(3) { Thread.new { described_class.server } }.map(&:value)
    expect(servers.uniq(&:object_id).size).to eq(1)
    expect(Dovetail::Server).to have_received(:new).once
  end

  it "refuses a change of the configuration after the server starts" do
    described_class.server
    expect { described_class.configure { |c| c.authorize = nil } }.to raise_error(/already started/)
  end

  it "keeps the feed in Rails.cache by default, so each process has the same cursors" do
    described_class.reset!
    expect(described_class.config.feed_log).to be_a(Dovetail::Rails::CacheFeedLog)
  end
end
