# frozen_string_literal: true

require "json"

module Dovetail
  # The wire protocol (docs/protocol.md), as @dovetail-ts/protocol has it. `parse` is the trust
  # boundary: the server calls it on each frame before it uses the frame.
  module Protocol
    ERROR_CODES = %w[invalid-message too-large unsupported-version unauthorized forbidden not-joined
                     rate-limited internal].freeze
    CLIENT_TYPES = %w[hello join leave write ping doc-update doc-sync awareness].freeze
    SERVER_TYPES = %w[welcome ack reject error feed pong doc-update doc-sync awareness].freeze
    SUPPORTED_VERSIONS = [1].freeze
    NOTIFICATION_TYPE = "notification"
    DEFAULT_LIMITS = { max_message_bytes: 1024 * 1024, max_name_length: 256, max_ops: 1000, max_depth: 32 }.freeze

    BASE64 = %r{\A(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\z}
    DATE_TIME = /\A\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))\z/
    # The range of each field of DATE_TIME, as `Date.parse` of JavaScript checks it.
    DATE_TIME_RANGES = [1..12, 1..31, 0..24, 0..59, 0..59, 0..23, 0..59].freeze
    # The hour 24 is only the end of a day: 24:00:00.
    AFTER_MIDNIGHT = /T24:(?!00:00(?:\.0+)?[Z+-])/
    # The nesting that JSON.parse allows above `max_depth`: the fields that `json` checks are at
    # most 7 levels below the root (feed, ops, op, document, included, resource, relationships).
    WRAPPER_DEPTH = 8
    USER_ROOM_PREFIX = "user:"

    # The result of `parse`: a message, or an error with `code`, `path` and `message`.
    Result = Struct.new(:message, :error) do
      def ok? = error.nil?
    end

    # A check that failed.
    class Failure < StandardError
      attr_reader :code, :path

      def initialize(path, message, code = "invalid-message")
        super(message)
        @path = path
        @code = code
      end
    end

    module_function

    # Checks that `input` (a frame as text, or a parsed hash) is a valid message. It never
    # raises. `from` is the side that sent it: `:client`, `:server` or nil for both.
    def parse(input, from: nil, limits: {})
      checker = Checker.new(DEFAULT_LIMITS.merge(limits))
      value = input.is_a?(String) ? checker.json_text(input) : input
      message = checker.object(value, "")
      types = { client: CLIENT_TYPES, server: SERVER_TYPES }.fetch(from, CLIENT_TYPES | SERVER_TYPES)
      type = message["type"]
      checker.fail("type", "is not a #{from || 'known'} message type") unless types.include?(type)
      checker.public_send("check_#{type.tr('-', '_')}", message)
      Result.new(message, nil)
    rescue Failure => e
      where = e.path.empty? ? "the message" : e.path
      Result.new(nil, { code: e.code, path: e.path, message: "#{where} #{e.message}" })
    rescue StandardError
      # `parse` never raises: an input that a check did not expect is not a valid message.
      Result.new(nil, { code: "invalid-message", path: "", message: "the message is not valid" })
    end

    # True when the text is an ISO 8601 date-time with each field in range.
    def date_time?(text)
      match = DATE_TIME.match(text) or return false
      return false if AFTER_MIDNIGHT.match?(text)

      match.captures.zip(DATE_TIME_RANGES).all? { |value, range| value.nil? || range.cover?(value.to_i) }
    end

    def encode(message) = JSON.generate(message)

    # The highest version in both lists, or nil.
    def negotiate_version(client_versions, server_versions = SUPPORTED_VERSIONS)
      (Array(client_versions) & server_versions).max
    end

    def user_room(user_id)
      raise ArgumentError, "user_room needs a user id" if user_id.to_s.empty?

      "#{USER_ROOM_PREFIX}#{user_id}"
    end

    def user_room?(room) = room.start_with?(USER_ROOM_PREFIX) && room.length > USER_ROOM_PREFIX.length

    # The checks of one message, with the limits and the path of each field.
    class Checker
      def initialize(limits)
        @limits = limits
        # True in a client write to a per-user room: a notification can be partial there.
        @partial = false
      end

      def fail(path, message, code = "invalid-message")
        raise Failure.new(path, message, code)
      end

      def json_text(text)
        max = @limits[:max_message_bytes]
        fail("", "is larger than #{max} bytes", "too-large") if text.bytesize > max
        fail("", "is not valid UTF-8") unless text.valid_encoding?
        JSON.parse(text, max_nesting: @limits[:max_depth] + WRAPPER_DEPTH)
      rescue JSON::NestingError
        fail("", "is nested deeper than #{@limits[:max_depth]}", "too-large")
      rescue JSON::ParserError, EncodingError
        fail("", "is not JSON")
      end

      def join(path, key)
        return "#{path}[#{key}]" if key.is_a?(Integer)

        path.empty? ? key : "#{path}.#{key}"
      end

      def object(value, path)
        fail(path, "must be an object") unless value.is_a?(Hash)
        value
      end

      def string(value, path)
        fail(path, "must be a string") unless value.is_a?(String)
        valid = value.valid_encoding? && (value.ascii_only? || value.encoding == Encoding::UTF_8)
        fail(path, "must be valid UTF-8") unless valid
        value
      end

      # A name. Its length is in UTF-16 units, as the length of a JavaScript string.
      def name(value, path)
        text = string(value, path)
        fail(path, "must not be empty") if text.empty?
        if text.encode(Encoding::UTF_16LE).bytesize / 2 > @limits[:max_name_length]
          fail(path, "is longer than #{@limits[:max_name_length]}", "too-large")
        end
        text
      end

      def optional_name(record, key, path)
        name(record[key], join(path, key)) if record.key?(key)
      end

      def base64(value, path)
        fail(path, "must be base64") unless BASE64.match?(string(value, path))
      end

      def integer(value, path)
        fail(path, "must be an integer") unless value.is_a?(Integer)
        value
      end

      def boolean(value, path)
        fail(path, "must be a boolean") unless value == true || value == false
      end

      def array(value, path)
        fail(path, "must be an array") unless value.is_a?(Array)
        value
      end

      # Any JSON value, within `max_depth`.
      def json(value, path, depth = 0)
        return json_leaf(value, path) unless value.is_a?(Array) || value.is_a?(Hash)

        fail(path, "is nested deeper than #{@limits[:max_depth]}", "too-large") if depth >= @limits[:max_depth]
        if value.is_a?(Array)
          value.each_with_index { |item, i| json(item, join(path, i), depth + 1) }
        else
          value.each { |key, item| json(item, join(path, key.to_s), depth + 1) }
        end
      end

      def json_leaf(value, path)
        case value
        when String then string(value, path)
        when nil, true, false, Integer then nil
        when Float then fail(path, "must be a finite number") unless value.finite?
        else fail(path, "must be a JSON value")
        end
      end

      def json_object(value, path)
        object(value, path)
        json(value, path)
      end

      def optional_json_object(record, key, path)
        json_object(record[key], join(path, key)) if record.key?(key)
      end

      def identifier(value, path)
        ref = object(value, path)
        name(ref["type"], join(path, "type"))
        name(ref["id"], join(path, "id"))
      end

      def resource(value, path)
        resource = object(value, path)
        type = name(resource["type"], join(path, "type"))
        name(resource["id"], join(path, "id"))
        optional_json_object(resource, "attributes", path)
        relationships(resource["relationships"], join(path, "relationships")) if resource.key?("relationships")
        optional_json_object(resource, "links", path)
        optional_json_object(resource, "meta", path)
        notification(resource, path) if type == NOTIFICATION_TYPE
      end

      def relationships(value, path)
        object(value, path).each { |key, relationship| relationship_entry(relationship, join(path, key)) }
      end

      def relationship_entry(relationship, at)
        one_or_many(object(relationship, at)["data"], join(at, "data")) { |ref, path| identifier(ref, path) }
        json(relationship, at)
      end

      # Primary data: one item, a list of items or nil. The block checks an item at its path.
      def one_or_many(data, path, &check)
        return each_item(data, path, &check) if data.is_a?(Array)

        yield data, path unless data.nil?
      end

      def each_item(items, path)
        items.each_with_index { |item, i| yield item, join(path, i) }
      end

      NOTIFICATION_DATES = { "createdAt" => false, "readAt" => true, "seenAt" => true, "archivedAt" => true }.freeze

      # A partial notification (a client write to the per-user room) can leave out each field.
      def notification(resource, path)
        return if @partial && !resource.key?("attributes")

        notification_attributes(object(resource["attributes"], "#{path}.attributes"), "#{path}.attributes")
        return if @partial && !resource.key?("relationships")

        notification_actors(object(resource["relationships"], "#{path}.relationships"), "#{path}.relationships")
      end

      def notification_attributes(attributes, path)
        name(attributes["verb"], "#{path}.verb") unless @partial && !attributes.key?("verb")
        NOTIFICATION_DATES.each do |key, nullable|
          next if @partial && !attributes.key?(key)
          next if nullable && attributes[key].nil?

          text = string(attributes[key], "#{path}.#{key}")
          fail("#{path}.#{key}", "must be an ISO 8601 date-time") unless Protocol.date_time?(text)
        end
      end

      def notification_actors(relationships, path)
        %w[actor target].each do |key|
          relationship = object(relationships[key], "#{path}.#{key}")
          identifier(relationship["data"], "#{path}.#{key}.data")
        end
      end

      def document(value, path)
        document = object(value, path)
        fail(join(path, "data"), "is required") unless document.key?("data")
        one_or_many(document["data"], join(path, "data")) { |item, at| resource(item, at) }
        if document.key?("included")
          included = join(path, "included")
          each_item(array(document["included"], included), included) { |item, at| resource(item, at) }
        end
        optional_json_object(document, "meta", path)
      end

      def store_op(value, path)
        op = object(value, path)
        case op["op"]
        when "upsert" then document(op["document"], join(path, "document"))
        when "delete" then identifier(op["ref"], join(path, "ref"))
        else fail(join(path, "op"), "must be 'upsert' or 'delete'")
        end
      end

      def api_error(value, path)
        error = object(value, path)
        %w[id status code title detail].each { |key| string(error[key], join(path, key)) if error.key?(key) }
        error_source(error["source"], join(path, "source")) if error.key?("source")
        optional_json_object(error, "meta", path)
      end

      def error_source(value, path)
        object(value, path).each { |key, item| string(item, join(path, key)) }
      end

      def check_hello(m)
        array(m["versions"], "versions").each_with_index { |v, i| integer(v, join("versions", i)) }
        string(m["token"], "token") if m.key?("token")
        return unless m.key?("client")

        client = object(m["client"], "client")
        name(client["name"], "client.name")
        name(client["version"], "client.version")
      end

      def check_join(m)
        name(m["id"], "id")
        name(m["room"], "room")
        optional_name(m, "since", "")
      end

      def check_leave(m)
        name(m["id"], "id")
        name(m["room"], "room")
      end

      def check_write(m)
        name(m["id"], "id")
        @partial = Protocol.user_room?(name(m["room"], "room"))
        store_op(m["op"], "op")
      end

      def check_ping(m) = name(m["id"], "id")

      def check_doc_update(m)
        name(m["room"], "room")
        name(m["doc"], "doc")
        base64(m["update"], "update")
        optional_name(m, "origin", "")
      end

      def check_doc_sync(m)
        name(m["room"], "room")
        name(m["doc"], "doc")
        case m["step"]
        when 1 then base64(m["stateVector"], "stateVector")
        when 2 then base64(m["update"], "update")
        else fail("step", "must be 1 or 2")
        end
      end

      def check_awareness(m)
        name(m["room"], "room")
        optional_name(m, "clientId", "")
        json_object(m["state"], "state") unless m["state"].nil?
      end

      def check_welcome(m)
        integer(m["version"], "version")
        name(m["session"], "session")
        name(object(m["user"], "user")["id"], "user.id") if m.key?("user")
      end

      def check_ack(m)
        name(m["ref"], "ref")
        optional_name(m, "cursor", "")
        boolean(m["reset"], "reset") if m.key?("reset")
        document(m["document"], "document") if m.key?("document")
      end

      def check_reject(m)
        name(m["ref"], "ref")
        status = integer(m["status"], "status")
        fail("status", "must be a 4xx status") unless (400..499).cover?(status)
        array(m["errors"], "errors").each_with_index { |e, i| api_error(e, join("errors", i)) }
      end

      def check_error(m)
        %w[ref room doc].each { |key| optional_name(m, key, "") }
        fail("code", "is not a known code") unless ERROR_CODES.include?(m["code"])
        string(m["message"], "message")
      end

      def check_feed(m)
        name(m["room"], "room")
        name(m["cursor"], "cursor")
        ops = array(m["ops"], "ops")
        fail("ops", "has more than #{@limits[:max_ops]} ops", "too-large") if ops.length > @limits[:max_ops]
        ops.each_with_index { |op, i| store_op(op, join("ops", i)) }
      end

      def check_pong(m) = name(m["ref"], "ref")
    end
  end
end
