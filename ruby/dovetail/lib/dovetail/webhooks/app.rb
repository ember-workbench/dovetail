# frozen_string_literal: true

require_relative "../endpoint"

module Dovetail
  # The HTTP endpoints of the webhooks as a Rack app, as the Node server has them:
  #
  #   POST /<source>   a webhook of a source of the inbox, with the signature of the sender
  #   POST /           { "action": "retry", "id": ... }
  #
  # For `POST /`, the user comes from the `Authorization: Bearer <token>` header and the
  # `authenticate` hook, and the `can_manage` rule must let the user ask.
  class WebhooksApp
    include Endpoint

    # The most bytes of the body of a `POST /`.
    MAX_REQUEST = 4096

    # `hub` is a Dovetail::Webhooks::Hub, or a proc that gives it. `max_body`: the most bytes of
    # the body of an inbox webhook.
    def initialize(hub, max_body: 1_048_576)
      @hub = hub
      @max_body = max_body
    end

    def call(env)
      path = env["PATH_INFO"].to_s.delete_prefix("/").delete_suffix("/")
      return refuse(404) if path.include?("/")
      return refuse(405) unless env["REQUEST_METHOD"] == "POST"

      path.empty? ? manage(env) : receive(path, env)
    end

    private

    def receive(name, env)
      hub = resolve(@hub)
      body = read(env, @max_body)
      return refuse(413) if body.bytesize > @max_body

      body = body.force_encoding(Encoding::UTF_8)
      return refuse(400) unless body.valid_encoding?

      answer(*hub.receive(name, headers: headers_of(env), body: body))
    end

    # The HTTP headers of a Rack request, with the names as the sender wrote them in lower case.
    def headers_of(env)
      env.each_with_object({}) do |(key, value), headers|
        headers[key.delete_prefix("HTTP_").downcase.tr("_", "-")] = value if key.start_with?("HTTP_")
      end
    end

    def manage(env)
      serve(env, @hub, MAX_REQUEST) do |hub, user, id|
        delivery = hub.get(id)
        next refuse(404) unless delivery
        next refuse(403) unless hub.can_manage?(user, delivery)

        answer(200, { "data" => hub.retry(id) || delivery })
      end
    end

    def parse(text) = id_of(text, Webhooks::ACTIONS)
  end
end
