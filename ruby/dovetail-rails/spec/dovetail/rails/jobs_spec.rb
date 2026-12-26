# frozen_string_literal: true

require "active_job"

ActiveJob::Base.logger = Logger.new(nil)

RSpec.describe "Dovetail::Rails jobs" do
  # A wire in memory: it keeps each frame that the server sends.
  class JobWire
    attr_reader :frames

    def initialize = @frames = []
    def send_text(text) = @frames << JSON.parse(text)
    def close(*) = nil
    def jobs = @frames.select { |f| f["type"] == "feed" }.flat_map { |f| f["ops"] }.map { |op| op["document"]["data"] }
    def states = jobs.map { |job| job["attributes"]["state"] }
  end

  class ExportJob < ActiveJob::Base
    include Dovetail::Rails::TracksJob

    tracks_dovetail rooms: ->(job) { "user:#{job.arguments.first}" }

    def perform(_user_id, rows)
      raise "no rows" if rows.zero?

      rows.times { |row| dovetail_job.progress(row + 1, rows) }
      dovetail_job.log("done")
      { "rows" => rows }
    end
  end

  class NamedJob < ActiveJob::Base
    include Dovetail::Rails::TracksJob

    tracks_dovetail name: "nightly", rooms: %w[ops], result: false, attributes: ->(job) { { "day" => job.arguments.first } }

    def perform(_day) = "a secret"
  end

  def member(room, user = "u1")
    wire = JobWire.new
    session = Dovetail::Rails.server.connect(wire)
    session.receive(JSON.generate({ "type" => "hello", "versions" => [1], "token" => user }))
    session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => room }))
    wire
  end

  around do |example|
    before = ActiveJob::Base.queue_adapter
    ActiveJob::Base.queue_adapter = :test
    example.run
  ensure
    ActiveJob::Base.queue_adapter = before
  end

  before do
    ::Rails.cache.clear
    Dovetail::Rails.configure do |c|
      c.feed_log = Dovetail::MemoryFeedLog.new
      c.authenticate = ->(token) { { "id" => token } }
      c.authorize = ->(*) { true }
    end
  end

  it "has one tracker for the process, with the jobs in Rails.cache" do
    expect(Dovetail::Rails.jobs).to be(Dovetail::Rails.jobs)
    job = Dovetail::Rails.jobs.start(name: "export", rooms: "user:u1")
    expect(Dovetail::Rails::CacheJobStore.new(::Rails.cache).load(job.id)[1]).to eq(%w[user:u1])
  end

  it "publishes a job when it is put in the queue, and its status while it runs" do
    wire = member("user:u1")
    job = ExportJob.perform_later("u1", 3)
    expect(wire.states).to eq(%w[queued])
    expect(wire.jobs.last).to include("id" => job.job_id)
    expect(wire.jobs.last["attributes"]).to include("name" => "export", "queue" => "default")
    job.perform_now
    last = wire.jobs.last["attributes"]
    expect(wire.states.first(2)).to eq(%w[queued running])
    expect(last).to include("state" => "succeeded", "done" => 3, "total" => 3, "log" => ["done"],
                            "result" => { "rows" => 3 })
  end

  it "fails the job with the message of the error, and raises the error" do
    wire = member("user:u1")
    job = ExportJob.perform_later("u1", 0)
    expect { job.perform_now }.to raise_error("no rows")
    expect(wire.jobs.last["attributes"]).to include("state" => "failed", "error" => "no rows")
  end

  it "tracks a job that runs with no queue" do
    wire = member("user:u1")
    ExportJob.perform_now("u1", 1)
    expect(wire.states.first).to eq("queued")
    expect(wire.states.last).to eq("succeeded")
  end

  it "gives the job to a member that joins later" do
    ExportJob.perform_later("u1", 3)
    expect(member("user:u1").states).to eq(%w[queued])
    expect(member("user:u2", "u2").states).to eq([])
  end

  it "takes a name, rooms, more attributes, and keeps the result off the job" do
    wire = member("ops")
    NamedJob.perform_now("monday")
    expect(wire.jobs.last["attributes"]).to include("name" => "nightly", "day" => "monday",
                                                    "state" => "succeeded", "result" => nil)
  end

  describe Dovetail::Rails::CacheJobStore do
    let(:store) { described_class.new(ActiveSupport::Cache::MemoryStore.new) }
    let(:now) { Time.utc(2026, 12, 11, 9) }

    def job(id, state = "queued") = { "type" => "job", "id" => id, "attributes" => { "state" => state } }

    it "lists the jobs of a room, the oldest first, and drops the expired ones" do
      store.save(job("a"), %w[r1], nil)
      store.save(job("b"), %w[r1 r2], nil)
      store.save(job("a", "running"), %w[r1], nil)
      expect(store.list("r1", now).map { |j| [j["id"], j["attributes"]["state"]] }).to eq([%w[a running], %w[b queued]])
      expect(store.list("r2", now).map { |j| j["id"] }).to eq(%w[b])
      expect(store.list("r3", now)).to eq([])
      store.save(job("a", "succeeded"), %w[r1], now + 60)
      expect(store.list("r1", now + 59).size).to eq(2)
      expect(store.list("r1", now + 61).map { |j| j["id"] }).to eq(%w[b])
      expect(store.load("a")).to be_nil
      expect(store.load("b")).to eq([job("b"), %w[r1 r2]])
    end
  end
end
