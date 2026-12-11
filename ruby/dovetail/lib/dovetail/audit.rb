# frozen_string_literal: true

require "digest"
require "json"
require "securerandom"

module Dovetail
  # The audit trail: who did what to which record, and when. An event is an `audit-event`
  # resource in the store feed, so it needs no new message and works on each transport. The
  # events of one record are a hash chain, so a removed or changed event shows.
  #
  #   audit = Dovetail::Audit::Trail.new(server)
  #   audit.record(action: "updated", actor: { "type" => "user", "id" => user.id.to_s },
  #                target: { "type" => "note", "id" => note.id.to_s },
  #                changes: { "title" => ["Plan", "Plan B"] })
  module Audit
    TYPE = "audit-event"
    # The text in place of a value that does not go into an event.
    REDACTED = "[redacted]"
    SECRET = /password|secret|token|key/i

    # A store raises it from `append` when another process took the place of the event in the
    # chain. The trail then makes the event again at the new end of the chain.
    class Conflict < StandardError; end

    class << self
      # The room of the audit trail of one record.
      def room(target)
        type, id = identifier(target).values_at("type", "id")
        raise ArgumentError, "Dovetail::Audit.room needs a type and an id" if type.empty? || id.empty?

        "audit:#{type}:#{id}"
      end

      # `{ "type" => ..., "id" => ... }` with strings, from a hash with string or symbol keys.
      def identifier(ref)
        { "type" => (ref["type"] || ref[:type]).to_s, "id" => (ref["id"] || ref[:id]).to_s }
      end

      # The text that the hash of an event covers: JSON with sorted keys and no white space.
      # Each server makes the same text.
      def canonical(event)
        attributes = event["attributes"]
        relationships = event["relationships"]
        generate(
          attributes.slice("action", "at", "changes", "summary", "metadata", "seq", "previousHash").merge(
            "id" => event["id"], "actor" => relationships["actor"]["data"], "target" => relationships["target"]["data"]
          )
        )
      end

      # SHA-256 of the text of an event, in hex.
      def hash(event) = Digest::SHA256.hexdigest(canonical(event))

      # Checks a chain, the oldest event first. Gives `{ ok: true, count: }`, or the first event
      # that is wrong: `{ ok: false, count:, seq:, id:, reason: }` with the reason `"order"`,
      # `"link"` or `"hash"`.
      def verify(events)
        previous = nil
        events.each_with_index do |event, index|
          attributes = event["attributes"]
          reason = if attributes["seq"] != index + 1 then "order"
                   elsif attributes["previousHash"] != previous then "link"
                   elsif hash(event) != attributes["hash"] then "hash"
                   end
          if reason
            return { ok: false, count: events.size, seq: attributes["seq"], id: event["id"], reason: reason }
          end

          previous = attributes["hash"]
        end
        { ok: true, count: events.size }
      end

      private

      def generate(value)
        case value
        when Hash then "{#{value.sort_by { |key, _| key.to_s }.map { |key, item| "#{JSON.generate(key.to_s)}:#{generate(item)}" }.join(',')}}"
        when Array then "[#{value.map { |item| generate(item) }.join(',')}]"
        else JSON.generate(value)
        end
      end
    end

    # The events in the memory of one process. For one process, and for tests. A store has
    # `last(target)`, `append(event, rooms)`, `list(room, limit:, before:)` (the newest first;
    # `before` is the id of an event) and `chain(target)` (the oldest first). With more than one
    # process, a store must refuse a second event with the same record and `seq`.
    class MemoryStore
      def initialize
        @chains = Hash.new { |hash, key| hash[key] = [] }
        @rooms = Hash.new { |hash, key| hash[key] = [] }
        @lock = Mutex.new
      end

      def last(target) = @lock.synchronize { copy(@chains[key(target)].last) }

      def append(event, rooms)
        event = copy(event)
        @lock.synchronize do
          @chains[key(event["relationships"]["target"]["data"])] << event
          rooms.each { |room| @rooms[room] << event }
        end
      end

      def list(room, limit: 50, before: nil)
        @lock.synchronize do
          all = @rooms.fetch(room, [])
          finish = before ? all.index { |event| event["id"] == before } || 0 : all.size
          copy(all[[finish - limit, 0].max...finish].reverse)
        end
      end

      def chain(target) = @lock.synchronize { copy(@chains.fetch(key(target), [])) }

      private

      def key(target) = Audit.identifier(target).values_at("type", "id")
      def copy(value) = Marshal.load(Marshal.dump(value))
    end

    # Keeps an audit trail on a Dovetail server.
    class Trail
      # `redact`: the fields whose values do not go into an event: a list of names, or a proc
      # that gets a name. The event still says that the field changed. Default: a name with
      # `password`, `secret`, `token` or `key`. `snapshot`: the newest events that a member gets
      # when it joins a room (0 sends none). `otel`: the OpenTelemetry API (default: the
      # `OpenTelemetry` module, when the app loaded it).
      def initialize(server, store: MemoryStore.new, clock: -> { Time.now }, id: -> { SecureRandom.uuid },
                     redact: nil, snapshot: 50, otel: :default)
        @server = server
        @store = store
        @clock = clock
        @make_id = id
        @secret = if redact.respond_to?(:call) then redact
                  elsif redact then ->(field) { redact.map(&:to_s).include?(field) }
                  else ->(field) { SECRET.match?(field) }
                  end
        @otel = otel == :default ? (::OpenTelemetry if defined?(::OpenTelemetry)) : otel
        @locks = Hash.new { |hash, key| hash[key] = Mutex.new }
        @lock = Mutex.new
        @stop = server.snapshot do |room, _user|
          newest = snapshot.positive? ? @store.list(room, limit: snapshot) : []
          # One document, the oldest first, so a client adds them in the order of the chain.
          newest.empty? ? nil : [{ "data" => newest.reverse }]
        end
      end

      # Makes an event, stores it and sends it to its rooms. `actor` is nil for the system.
      # `rooms`: default the audit room of the target, `audit:<type>:<id>`.
      def record(action:, target:, actor: nil, changes: nil, summary: nil, metadata: {}, rooms: nil, id: nil,
                 traceparent: nil)
        target = Audit.identifier(target)
        rooms = rooms.nil? ? [Audit.room(target)] : Array(rooms).map(&:to_s)
        event = { "type" => TYPE, "id" => (id || @make_id.call).to_s, "attributes" => {
          "action" => action.to_s, "at" => @clock.call.utc.strftime("%Y-%m-%dT%H:%M:%S.%LZ"),
          "changes" => redacted(changes), "summary" => summary, "metadata" => plain(metadata),
          "seq" => nil, "previousHash" => nil, "hash" => nil, "traceparent" => traceparent || active_trace
        }, "relationships" => { "actor" => { "data" => actor && Audit.identifier(actor) },
                                "target" => { "data" => target } } }
        # One event of a record at a time, so two events do not get the same place.
        @lock.synchronize { @locks[target] }.synchronize { link(event, target, rooms) }
        # A copy, because the feed log of the server keeps the document.
        rooms.each { |room| @server.publish(room, { "data" => Marshal.load(Marshal.dump(event)) }) }
        event
      end

      # The events of a room, the newest first, for a route that loads older events.
      def list(room, limit: 50, before: nil) = @store.list(room, limit: limit, before: before)

      # Checks the hash chain of a record. See `Dovetail::Audit.verify`.
      def verify(target) = Audit.verify(@store.chain(Audit.identifier(target)))

      # Removes the snapshot provider.
      def stop = @stop.call

      private

      def link(event, target, rooms, tries = 5)
        last = @store.last(target)
        attributes = event["attributes"]
        attributes["seq"] = (last ? last["attributes"]["seq"] : 0) + 1
        attributes["previousHash"] = last && last["attributes"]["hash"]
        attributes["hash"] = Audit.hash(event)
        @store.append(event, rooms)
      rescue Conflict
        raise if (tries -= 1).zero?

        retry
      end

      def redacted(changes)
        return nil if changes.nil?

        changes.to_h do |field, change|
          field = field.to_s
          [field, @secret.call(field) ? [REDACTED, REDACTED] : plain(change)]
        end
      end

      # JSON values with string keys, as the wire has them.
      def plain(value) = JSON.parse(JSON.generate(value))

      def active_trace
        return nil unless @otel

        carrier = {}
        @otel.propagation.inject(carrier)
        carrier["traceparent"]
      end
    end
  end
end
