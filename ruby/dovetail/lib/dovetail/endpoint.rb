# frozen_string_literal: true

require "json"

module Dovetail
  # What the Rack apps of the modules share: the user of a request, its JSON body and the
  # JSON:API answers.
  #
  # @api private
  module Endpoint
    JSON_API = { "content-type" => "application/vnd.api+json" }.freeze
    TITLES = { 400 => "Bad request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not found",
               405 => "Method not allowed", 413 => "Content too large" }.freeze

    private

    # Runs one `POST` with a JSON body. `given` is the module, or a proc that gives it. `max` is
    # the most bytes of the body. The block gets the module, the user and what `parse` of the app
    # gives for the body. A nil from `parse` is a bad request.
    def serve(env, given, max)
      return refuse(405) unless env["REQUEST_METHOD"] == "POST"

      service = resolve(given)
      user = user_of(service.server, env)
      return refuse(401) unless user

      text = read(env, max)
      return refuse(413) if text.bytesize > max

      asked = parse(text)
      asked ? yield(service, user, asked) : refuse(400)
    end

    def resolve(given) = given.respond_to?(:call) ? given.call : given

    # The user of the `Authorization: Bearer <token>` header, from the `authenticate` hook.
    def user_of(server, env)
      header = env["HTTP_AUTHORIZATION"].to_s
      server.authenticate(header.start_with?("Bearer ") ? header.delete_prefix("Bearer ") : nil)
    end

    # The body of a request, with at most one byte more than `max`. The text is not frozen, also
    # when the body is empty.
    def read(env, max) = env["rack.input"]&.read(max + 1) || +""

    # The JSON object of a body with one of the `actions`, or nil when the body is not valid.
    def action_of(text, actions)
      body = JSON.parse(text)
      body if body.is_a?(Hash) && actions.include?(body["action"])
    rescue JSON::ParserError
      nil
    end

    # The `id` of a body with one of the `actions`, or nil when the body is not valid.
    def id_of(text, actions)
      body = action_of(text, actions)
      body["id"] if body && text?(body["id"])
    end

    # The type and the id of a value, or nil when it is not a valid target. A type has no colon,
    # so the room of the target is clear.
    def target_of(value)
      return nil unless value.is_a?(Hash)

      type, id = value.values_at("type", "id")
      return nil unless text?(type) && text?(id)
      return nil if type.include?(":") || type.size + id.size > 512

      { "type" => type, "id" => id }
    end

    # True for a text that is not empty.
    def text?(value) = value.is_a?(String) && !value.empty?

    def answer(status, body) = [status, JSON_API.dup, [JSON.generate(body)]]

    def refuse(status, title = TITLES[status])
      answer(status, { "errors" => [{ "status" => status.to_s, "title" => title }] })
    end
  end
end
