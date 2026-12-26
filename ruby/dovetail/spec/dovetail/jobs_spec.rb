# frozen_string_literal: true

RSpec.describe Dovetail::Jobs::Tracker do
  # A server that keeps each publish.
  class JobServer
    attr_reader :feed, :providers

    def initialize
      @feed = []
      @providers = []
    end

    def publish(room, document)
      @feed << [room, Marshal.load(Marshal.dump(document["data"]))]
      "c1"
    end

    def snapshot(&provider)
      @providers << provider
      -> { @providers.delete(provider) }
    end

    def states = @feed.map { |_room, job| job["attributes"] }
    def snapshot_of(room) = @providers.flat_map { |p| p.call(room, nil) }.map { |d| d["data"] }
  end

  let(:server) { JobServer.new }
  let(:now) { [Time.utc(2026, 12, 11, 9)] }
  let(:ids) { (1..).each }
  let(:options) { {} }
  let(:jobs) do
    described_class.new(server, clock: -> { now[0] }, id: -> { "j#{ids.next}" }, otel: nil, **options)
  end

  it "publishes a queued job to the room of the job" do
    job = jobs.start(name: "export")
    expect(job.id).to eq("j1")
    expect(server.feed).to eq([["job:j1", {
      "type" => "job", "id" => "j1",
      "attributes" => {
        "name" => "export", "state" => "queued", "progress" => nil, "done" => nil, "total" => nil,
        "message" => nil, "log" => [], "queuedAt" => "2026-12-11T09:00:00.000Z", "startedAt" => nil,
        "finishedAt" => nil, "error" => nil, "result" => nil, "traceparent" => nil
      }
    }]])
  end

  it "takes an id, rooms, a total, a message and more attributes" do
    jobs.start(id: "import-7", name: "import", rooms: %w[user:u1 team:t1], total: 40, message: "Waiting",
               attributes: { "file" => "people.csv" })
    expect(server.feed.map(&:first)).to eq(%w[user:u1 team:t1])
    expect(server.states[0]).to include("total" => 40, "done" => 0, "progress" => 0, "message" => "Waiting",
                                        "file" => "people.csv")
  end

  context "with no interval" do
    let(:options) { { throttle: 0 } }

    it "follows a job from running to succeeded" do
      job = jobs.start(name: "export")
      now[0] += 1
      job.running("Reading rows")
      job.progress(5, 20)
      job.progress(0.5)
      job.log("row 10 has no email")
      now[0] += 2
      job.succeed({ "url" => "/exports/1.csv" })
      expect(server.states.map { |a| a.values_at("state", "progress", "done", "total", "message") }).to eq([
        ["queued", nil, nil, nil, nil],
        ["running", nil, nil, nil, "Reading rows"],
        ["running", 0.25, 5, 20, "Reading rows"],
        ["running", 0.5, 5, 20, "Reading rows"],
        ["running", 0.5, 5, 20, "Reading rows"],
        ["succeeded", 1, 20, 20, "Reading rows"]
      ])
      expect(server.states.last).to include("startedAt" => "2026-12-11T09:00:01.000Z",
                                            "finishedAt" => "2026-12-11T09:00:03.000Z",
                                            "log" => ["row 10 has no email"],
                                            "result" => { "url" => "/exports/1.csv" })
      expect(job.resource["attributes"]["state"]).to eq("succeeded")
    end

    it "keeps the progress between 0 and 1, and starts a queued job at the first progress" do
      job = jobs.start(name: "export")
      job.progress(30, 20, "Almost")
      expect(server.states.last).to include("state" => "running", "progress" => 1, "message" => "Almost")
      job.progress(-1)
      expect(server.states.last["progress"]).to eq(0)
      job.progress(Float::NAN)
      expect(server.states.last["progress"]).to eq(0)
    end

    it "ignores each change after the end of a job" do
      job = jobs.start(name: "export")
      job.succeed
      count = server.feed.size
      job.progress(0.1)
      job.log("late")
      job.fail("late")
      job.running
      expect(server.feed.size).to eq(count)
    end

    it "runs a block as a job" do
      result = jobs.run(name: "export") do |job|
        job.progress(1, 2)
        { "rows" => 2 }
      end
      expect(result).to eq("rows" => 2)
      expect(server.states.map { |a| a["state"] }).to eq(%w[queued running running succeeded])
      expect(server.states.last["result"]).to eq("rows" => 2)
      expect { jobs.run(name: "export") { raise "no disk" } }.to raise_error("no disk")
      expect(server.states.last).to include("state" => "failed", "error" => "no disk")
    end

    it "does not put a result that is not JSON on the job" do
      jobs.run(name: "export") { Object.new }
      expect(server.states.last).to include("state" => "succeeded", "result" => nil)
    end
  end

  it "keeps only the last lines of the log" do
    tracker = described_class.new(server, log_lines: 3, throttle: 0, otel: nil)
    job = tracker.start(name: "export")
    (1..5).each { |line| job.log("line #{line}") }
    expect(job.resource["attributes"]["log"]).to eq(["line 3", "line 4", "line 5"])
  end

  it "fails with the message of the error, and cancels" do
    jobs.start(name: "export").fail(RuntimeError.new("disk full"))
    expect(server.states.last).to include("state" => "failed", "error" => "disk full", "progress" => nil)
    jobs.start(name: "export").fail("no rows")
    expect(server.states.last["error"]).to eq("no rows")
    jobs.start(name: "export").cancel
    expect(server.states.last).to include("state" => "cancelled", "finishedAt" => "2026-12-11T09:00:00.000Z")
  end

  it "sends at most one progress in each interval, and the newest state with the next change" do
    job = jobs.start(name: "export")
    job.running
    (1..50).each { |row| job.progress(row, 100) }
    # The queued job, the first change, and nothing more in the interval. Ruby has no timer here.
    expect(server.states.map { |a| a["done"] }).to eq([nil, nil])
    now[0] += 0.1
    job.progress(51, 100)
    expect(server.states.last["done"]).to eq(51)
    job.progress(52, 100)
    job.succeed
    expect(server.states.last(2).map { |a| a["state"] }).to eq(%w[running succeeded])
    expect(server.states.last["done"]).to eq(100)
  end

  it "gives the jobs of a room to a member that joins later" do
    tracker = described_class.new(server, clock: -> { now[0] }, id: -> { "j#{ids.next}" }, keep: 60, otel: nil)
    one = tracker.start(name: "export", rooms: "user:u1")
    tracker.start(name: "import", rooms: %w[user:u1 user:u2])
    tracker.start(name: "scan")
    expect(server.snapshot_of("user:u1").map { |job| job["id"] }).to eq(%w[j1 j2])
    expect(server.snapshot_of("user:u2").map { |job| job["id"] }).to eq(%w[j2])
    expect(server.snapshot_of("job:j3").map { |job| job["id"] }).to eq(%w[j3])
    expect(server.snapshot_of("user:u3")).to eq([])
    one.succeed
    now[0] += 59
    expect(server.snapshot_of("user:u1").map { |job| job["id"] }).to eq(%w[j1 j2])
    now[0] += 2
    expect(server.snapshot_of("user:u1").map { |job| job["id"] }).to eq(%w[j2])
  end

  it "attaches a worker to a job that another tracker made, through the store" do
    store = Dovetail::Jobs::MemoryStore.new
    web = described_class.new(server, store: store, otel: nil)
    other = JobServer.new
    worker = described_class.new(other, store: store, throttle: 0, otel: nil)
    web.start(id: "j9", name: "export", rooms: "user:u1")
    job = worker.attach("j9")
    job.running
    job.progress(1, 4)
    expect(other.feed.map(&:first)).to eq(%w[user:u1 user:u1])
    expect(server.snapshot_of("user:u1")[0]["attributes"]).to include("state" => "running", "done" => 1)
    expect(worker.attach("none")).to be_nil
  end

  it "stops: it gives no snapshot" do
    jobs.start(name: "export")
    jobs.stop
    expect(server.providers).to eq([])
  end

  it "works with a real server" do
    real = Dovetail::Server.new(on_warning: ->(_message) {})
    tracker = described_class.new(real, otel: nil)
    job = tracker.start(name: "export", rooms: "user:u1")
    job.running("Halfway")
    expect(tracker.get(job.id)["attributes"]["message"]).to eq("Halfway")
  end

  context "with OpenTelemetry" do
    # The part of the OpenTelemetry API that the tracker uses.
    class FakeOtel
      Span = Struct.new(:name, :attributes, :parent) do
        def set_attribute(key, value) = attributes[key] = value
      end

      attr_reader :spans
      attr_accessor :active

      def initialize
        @spans = []
        @active = "00-aaaa-bbbb-01"
        @current = nil
      end

      def propagation = self
      def inject(carrier) = (carrier["traceparent"] = @active if @active)
      def extract(carrier) = { from: carrier["traceparent"] }
      def tracer_provider = self
      def tracer(_name, _version = nil) = self

      def with_current(context)
        @current = context
        yield
      ensure
        @current = nil
      end

      def in_span(name, attributes: {})
        span = Span.new(name, attributes.dup, @current)
        @spans << span
        yield span
      end
    end

    let(:otel) { FakeOtel.new }
    let(:jobs) { described_class.new(server, id: -> { "j#{ids.next}" }, otel: otel, context: otel) }

    it "keeps the trace context of the code that makes the job" do
      expect(jobs.start(name: "export").resource["attributes"]["traceparent"]).to eq("00-aaaa-bbbb-01")
      otel.active = nil
      expect(jobs.start(name: "export").resource["attributes"]["traceparent"]).to be_nil
      given = jobs.start(name: "export", traceparent: "00-cccc-dddd-01")
      expect(given.resource["attributes"]["traceparent"]).to eq("00-cccc-dddd-01")
    end

    it "runs the job in a span that continues that trace" do
      jobs.run(name: "export", rooms: "user:u1") { |job| job.progress(3, 3) }
      expect(otel.spans.map(&:to_a)).to eq([["job export", {
        "dovetail.job.id" => "j1", "dovetail.job.name" => "export", "dovetail.job.state" => "succeeded"
      }, { from: "00-aaaa-bbbb-01" }]])
    end

    it "puts the failed state on the span, and lets the error go to the tracer" do
      expect { jobs.run(name: "export") { raise "no disk" } }.to raise_error("no disk")
      expect(otel.spans[0].attributes["dovetail.job.state"]).to eq("failed")
    end
  end
end
