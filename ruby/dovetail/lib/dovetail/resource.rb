# frozen_string_literal: true

module Dovetail
  # What the modules share to make the resources that they send to the store feed.
  #
  # @api private
  module Resource
    module_function

    def copy(value) = value && Marshal.load(Marshal.dump(value))

    # A time as JavaScript writes it: UTC, with milliseconds.
    def iso(time) = time.utc.strftime("%Y-%m-%dT%H:%M:%S.%LZ")

    # Sends a resource to the store feed of each room. Each room gets a copy, because the feed log
    # of the server keeps the document.
    def publish(server, rooms, resource)
      rooms.each { |room| server.publish(room, { "data" => copy(resource) }) }
    end

    # The id of a user, from an object with `id` or from a hash.
    def user_id(user)
      (user.respond_to?(:id) ? user.id : user[:id] || user["id"]).to_s
    end

    # The resource identifier of a user.
    def user(user) = { "type" => "user", "id" => user_id(user) }

    # The `name` of a user, or nil when it has none.
    def name_of(user)
      name = if user.respond_to?(:name) then user.name
             elsif user.respond_to?(:[]) then user[:name] || user["name"]
             end
      name&.to_s
    end

    # The type and the id of a record, from a hash or from an object with `type` and `id`. Raises
    # an `ArgumentError` with `message` when one of them is empty.
    def identifier(target, message)
      type, id = type_and_id(target).map(&:to_s)
      raise ArgumentError, message if type.empty? || id.empty?

      { "type" => type, "id" => id }
    end

    def type_and_id(target)
      if target.respond_to?(:id) || !target.respond_to?(:to_h)
        return [target.respond_to?(:type) ? target.type : target.class.name.downcase, target.id]
      end

      target.to_h.transform_keys(&:to_s).values_at("type", "id")
    end
  end
end
