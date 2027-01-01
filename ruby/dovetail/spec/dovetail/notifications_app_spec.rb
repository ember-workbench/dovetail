# frozen_string_literal: true

require "json"
require "stringio"

RSpec.describe Dovetail::NotificationsApp do
  let(:server) do
    Dovetail::Server.new(authenticate: ->(token) { token == "secret-u2" ? { "id" => "u2" } : nil })
  end
  let(:app) { described_class.new(server) }
  let(:payload) do
    { verb: "commented", actor: { "type" => "user", "id" => "u1" }, target: { "type" => "note", "id" => "7" } }
  end

  def call(method, path, query = "", token: "secret-u2")
    env = { "REQUEST_METHOD" => method, "PATH_INFO" => path, "QUERY_STRING" => query, "rack.input" => StringIO.new }
    env["HTTP_AUTHORIZATION"] = "Bearer #{token}" if token
    status, headers, body = app.call(env)
    [status, headers, body.join]
  end

  it "lists pages of the notifications of the user of the token" do
    3.times { |i| server.notify("u2", **payload, id: "n#{i}") }
    server.notify("u3", **payload)
    status, headers, body = call("GET", "/", "limit=2")
    expect(status).to eq(200)
    expect(headers["content-type"]).to eq("application/vnd.api+json")
    page = JSON.parse(body)
    expect(page["data"].map { |n| n["id"] }).to eq(%w[n2 n1])
    expect(page["meta"]).to eq("next" => "n1", "unread" => 3)
    page = JSON.parse(call("GET", "", "limit=2&before=n1")[2])
    expect(page["data"].map { |n| n["id"] }).to eq(%w[n0])
  end

  it "marks all as read" do
    2.times { server.notify("u2", **payload) }
    expect(JSON.parse(call("POST", "/read-all")[2])).to eq("meta" => { "updated" => 2 })
    expect(server.notifications.unread_count("u2")).to eq(0)
  end

  it "answers 401 without a user, and does not show the token" do
    status, _, body = call("GET", "/", token: "leaked-token")
    expect(status).to eq(401)
    expect(body).not_to include("leaked-token")
  end

  it "answers 400 for an unknown filter, and 404 for an unknown path" do
    expect(call("GET", "/", "filter=nope").first).to eq(400)
    expect(call("GET", "/nope").first).to eq(404)
    expect(call("POST", "/").first).to eq(404)
    expect(call("GET", "/read-all").first).to eq(404)
  end

  it "answers 400 for a query with raw bytes that are not ASCII, and takes the default for a bad limit" do
    expect(call("GET", "/", "before=\u00e9").first).to eq(400)
    expect(call("GET", "/", "limit=many").first).to eq(200)
  end

  it "needs a Bearer header, and takes a user with an id method" do
    user = Struct.new(:id).new(2)
    users = described_class.new(Dovetail::Server.new(authenticate: ->(_t) { user }, on_warning: ->(_m) {}))
    env = { "REQUEST_METHOD" => "GET", "PATH_INFO" => "/" }
    expect(users.call(env.merge("HTTP_AUTHORIZATION" => "Bearer t")).first).to eq(200)
    expect(users.call(env.merge("HTTP_AUTHORIZATION" => "Basic t")).first).to eq(401)
    expect(users.call(env).first).to eq(401)
  end

  it "takes a proc that gives the server, so a Rails app can mount it before the server starts" do
    lazy = described_class.new(-> { server })
    env = { "REQUEST_METHOD" => "GET", "PATH_INFO" => "/", "QUERY_STRING" => "", "HTTP_AUTHORIZATION" => "Bearer secret-u2" }
    expect(lazy.call(env).first).to eq(200)
  end
end
