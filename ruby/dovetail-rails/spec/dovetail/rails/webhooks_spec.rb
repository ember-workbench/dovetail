# frozen_string_literal: true

require "active_job"
require "generators/dovetail/webhooks/webhooks_generator"

ActiveJob::Base.logger = Logger.new(nil)

# The tables of the webhooks generator.
dir = Dir.mktmpdir
Dovetail::Generators::WebhooksGenerator.start(["--quiet"], destination_root: dir)
Dir["#{dir}/db/migrate/*.rb"].each { |file| require file }
CreateDovetailWebhooks.migrate(:up)

RSpec.describe "Dovetail::Rails webhooks" do
  include ActiveJob::TestHelper

  let(:secret) { "whsec_#{['a secret of the specs'].pack('m0')}" }
  let(:sent) { [] }
  let(:answers) { [200] }

  around do |example|
    before = ActiveJob::Base.queue_adapter
    ActiveJob::Base.queue_adapter = :test
    example.run
  ensure
    ActiveJob::Base.queue_adapter = before
  end

  before do
    Dovetail::Rails::WebhookRoomRecord.delete_all
    Dovetail::Rails::WebhookRecord.delete_all
    Dovetail::Rails.reset!
    Dovetail::Rails.configure do |c|
      c.fanout = Dovetail::LocalFanout.new
      c.feed_log = Dovetail::MemoryFeedLog.new
      c.authenticate = ->(token) { token && { "id" => token } }
      c.authorize = ->(*) { true }
      c.webhook_http = lambda do |url, headers, body, _timeout|
        sent << [url, headers, body]
        answers.size > 1 ? answers.shift : answers.first
      end
    end
    Dovetail::Rails.webhooks.endpoint("crm", url: "https://crm.example.com/hooks?key=1", secret: secret)
  end

  after { Dovetail::Rails.reset! }

  def member(room = "webhooks")
    wire = Wire.new
    session = Dovetail::Rails.server.connect(wire)
    session.receive(JSON.generate({ "type" => "hello", "versions" => [1], "token" => "u9" }))
    session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => room }))
    wire
  end

  def states(wire)
    wire.frames.select { |frame| frame["type"] == "feed" }.flat_map { |frame| frame["ops"] }.map do |op|
      op["document"]["data"]["attributes"]["state"]
    end
  end

  def signed(id, body)
    at = Time.now.to_i
    { "webhook-id" => id, "webhook-timestamp" => at.to_s,
      "webhook-signature" => Dovetail::Webhooks::Signature.sign(secret: secret, id: id, timestamp: at, body: body) }
  end

  def rack(path, body, headers = {})
    env = { "REQUEST_METHOD" => "POST", "PATH_INFO" => path, "SCRIPT_NAME" => "", "rack.input" => StringIO.new(body) }
    headers.each { |name, value| env["HTTP_#{name.upcase.tr('-', '_')}"] = value }
    status, _headers, parts = Dovetail::Rails.app.call(env)
    [status, JSON.parse(parts.join)]
  end

  it "has one hub for the process, with the deliveries in the database" do
    first = Dovetail::Rails.webhooks
    expect(Dovetail::Rails.webhooks).to be(first)
    delivery = Dovetail::Rails.webhooks.deliver("crm", event: "invoice.paid", payload: { "id" => 7 })
    record = Dovetail::Rails::WebhookRecord.find_by!(uid: delivery["id"])
    expect(record.attributes.values_at("direction", "state")).to eq(%w[out pending])
    expect(JSON.parse(record.body)["data"]).to eq("id" => 7)
    expect(Dovetail::Rails::RecordWebhookStore.new.load(delivery["id"])).to eq([delivery, %w[webhooks], record.body])
  end

  it "sends a delivery in an ActiveJob job, and the members see each state" do
    wire = member
    delivery = Dovetail::Rails.webhooks.deliver("crm", event: "invoice.paid", payload: { "id" => 7 })
    expect(sent).to be_empty
    expect(enqueued_jobs.map { |job| job["arguments"] }).to eq([[delivery["id"]]])
    perform_enqueued_jobs
    expect(sent.size).to eq(1)
    expect(sent[0][1]["webhook-id"]).to eq(delivery["id"])
    expect(states(wire)).to eq(%w[pending delivered])
    expect(Dovetail::Rails.webhooks.get(delivery["id"])["attributes"]).to include("url" => "https://crm.example.com/hooks",
                                                                                  "attempts" => 1, "status" => 200)
  end

  it "plans the next attempt as a job at the time of the backoff" do
    answers.replace([503, 200])
    delivery = Dovetail::Rails.webhooks.deliver("crm", event: "invoice.paid", payload: {})
    perform_enqueued_jobs
    after = Dovetail::Rails.webhooks.get(delivery["id"])["attributes"]
    expect(after.values_at("state", "status", "error")).to eq(["retrying", 503, "HTTP 503"])
    expect(enqueued_jobs.size).to eq(1)
    expect(Time.at(enqueued_jobs[0][:at])).to be_within(1).of(Time.iso8601(after["nextAttemptAt"]))
    # The job comes before its time: no attempt.
    perform_enqueued_jobs
    expect(sent.size).to eq(1)
    expect(Dovetail::Rails.webhooks.retry(delivery["id"])["attributes"]["state"]).to eq("delivered")
  end

  it "gives the deliveries of a room to a member that joins later, and not the expired ones" do
    Dovetail::Rails.webhooks.deliver("crm", event: "one", payload: {}, id: "d1")
    Dovetail::Rails.webhooks.deliver("crm", event: "two", payload: {}, id: "d2", rooms: "other")
    perform_enqueued_jobs
    expect(states(member)).to eq(%w[delivered])
    Dovetail::Rails::WebhookRecord.update_all(expires_at: 1.minute.ago)
    expect(states(member)).to eq([])
    expect(Dovetail::Rails::RecordWebhookStore.new.sweep).to eq(2)
    expect([Dovetail::Rails::WebhookRecord.count, Dovetail::Rails::WebhookRoomRecord.count]).to eq([0, 0])
  end

  it "gives the deliveries that wait for an attempt to resume" do
    Dovetail::Rails.webhooks.deliver("crm", event: "one", payload: {}, id: "d1")
    clear_enqueued_jobs
    expect(Dovetail::Rails.webhooks.resume).to eq(1)
    expect(enqueued_jobs.map { |job| job["arguments"] }).to eq([["d1"]])
  end

  it "takes a webhook of a source at /webhooks/<source>, and only once" do
    got = []
    Dovetail::Rails.webhooks.source("billing", verify: Dovetail::Webhooks::Signature.standard(secret)) do |webhook|
      got << webhook[:payload]
    end
    body = JSON.generate("type" => "invoice.paid", "data" => { "id" => 7 })
    expect(rack("/webhooks/billing", body, signed("evt_1", body))).to eq([200, { "meta" => { "duplicate" => false } }])
    expect(rack("/webhooks/billing", body, signed("evt_1", body))).to eq([200, { "meta" => { "duplicate" => true } }])
    expect(got).to eq([{ "type" => "invoice.paid", "data" => { "id" => 7 } }])
    expect(rack("/webhooks/billing", body, signed("evt_2", "other"))[0]).to eq(401)
    expect(Dovetail::Rails::WebhookRecord.pluck(:uid, :direction, :state)).to eq([["billing:evt_1", "in", "delivered"]])
  end

  it "lets a user ask for one more attempt at /webhooks when the rule agrees" do
    answers.replace([500, 200])
    Dovetail::Rails.webhooks.deliver("crm", event: "one", payload: {}, id: "d1")
    perform_enqueued_jobs
    request = JSON.generate("action" => "retry", "id" => "d1")
    expect(rack("/webhooks", request, "authorization" => "Bearer u1")[0]).to eq(403)
    Dovetail::Rails.reset!
    Dovetail::Rails.configure do |c|
      c.fanout = Dovetail::LocalFanout.new
      c.authenticate = ->(token) { token && { "id" => token } }
      c.webhook_manage = ->(user, _delivery) { user["id"] == "admin" }
      c.webhook_http = ->(*) { 200 }
      c.webhook_endpoints = ->(name) { { url: "https://#{name}.example.com/hooks", secret: secret } }
    end
    status, answer = rack("/webhooks", request, "authorization" => "Bearer admin")
    expect([status, answer["data"]["attributes"]["state"]]).to eq([200, "delivered"])
  end
end
