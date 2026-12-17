# frozen_string_literal: true

# The dummy Rails app of the conformance suite (packages/conformance/README.md). It serves
# `Dovetail::Channel` on a real ActionCable server with Puma, with the fixture hooks of the
# conformance contract. The global setup of the suite starts it:
#
#   bundle exec ruby conformance/server.rb <port>
require "logger"
require "rails"
require "action_controller/railtie"
require "action_cable/engine"
require "puma"
require "dovetail/rails"

port = Integer(ARGV.fetch(0))

# The smallest app with ActionCable.
class ConformanceApp < Rails::Application
  config.load_defaults 7.1
  config.eager_load = false
  config.secret_key_base = "conformance"
  config.logger = Logger.new(nil)
  config.hosts.clear
  config.cache_store = :memory_store
  config.action_cable.disable_request_forgery_protection = true
  # The default worker pool: the channel runs the numbered frames of a connection in order (R6).
end

ConformanceApp.initialize!
ActionCable.server.config.cable = { "adapter" => "async" }
ActionCable.server.config.logger = Logger.new(nil)
ConformanceApp.routes.draw do
  mount ActionCable.server => "/cable"
  mount Dovetail::Rails.app => "/dovetail"
  get "/up" => ->(_env) { [200, {}, ["ok"]] }
end

Dovetail::Rails.configure do |config|
  config.authenticate = ->(token) { token == "bad" ? nil : { "id" => token || "anonymous" } }
  config.authorize = lambda do |_user, room, action|
    room != "conformance:forbidden" && !(room == "conformance:read-only" && action == "write")
  end
  config.handle_write = lambda do |write|
    op = write[:op]
    user_id = write[:user]["id"]
    next { ok: true } if op["op"] == "delete" || !op["document"]["data"].is_a?(Hash)

    data = op["document"]["data"]
    attributes = data["attributes"] || {}
    if attributes["title"] == ""
      next { ok: false, status: 422,
             errors: [{ "status" => "422", "title" => "Invalid", "source" => { "pointer" => "/data/attributes/title" } }] }
    end
    if data["type"] == "comment" && attributes["notify"].is_a?(String)
      Dovetail::Rails.notify(attributes["notify"], id: "n-#{data['id']}", verb: "commented",
                                                   actor: { "type" => "user", "id" => user_id },
                                                   target: { "type" => "comment", "id" => data["id"] })
      next { ok: true }
    end
    { ok: true, document: { "data" => data.merge("attributes" => attributes.merge("editedBy" => user_id)) } }
  end
end

server = Puma::Server.new(ConformanceApp, nil, min_threads: 1, max_threads: 8)
server.add_tcp_listener("127.0.0.1", port)
%w[INT TERM].each { |signal| trap(signal) { server.stop } }
warn "dovetail conformance server on #{port}"
server.run.join
