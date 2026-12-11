# frozen_string_literal: true

require "json"
require "time"

module Dovetail
  # Record locks: one user edits a record at a time. A lock is a `record-lock` resource in the
  # store feed, so the members of the lock room see who edits the record on each transport. A
  # client asks for the lock with an HTTP request (`Dovetail::LocksApp`). A lock ends by itself
  # when its holder does not renew it, so a closed tab does not keep a record locked.
  module Locks
    TYPE = "record-lock"
    ACTIONS = %w[acquire release take-over].freeze

    module_function

    # The type and the id of a record, from a hash or from an object with `type` and `id`.
    def identifier(target)
      type, id = if target.respond_to?(:to_h) && !target.respond_to?(:id)
                   hash = target.to_h.transform_keys(&:to_s)
                   [hash["type"], hash["id"]]
                 else
                   [target.respond_to?(:type) ? target.type : target.class.name.downcase, target.id]
                 end
      raise ArgumentError, "dovetail: a lock needs a type and an id" if type.to_s.empty? || id.to_s.empty?

      { "type" => type.to_s, "id" => id.to_s }
    end

    # The id of the lock of a record: `<type>:<id>`.
    def id(target)
      target = identifier(target)
      "#{target['type']}:#{target['id']}"
    end

    # The room of the lock of one record.
    def room(target) = "lock:#{id(target)}"

    def iso(time) = time.utc.strftime("%Y-%m-%dT%H:%M:%S.%LZ")
    def holder(lock) = lock && lock["relationships"]["holder"]["data"]["id"]
    def live?(lock, now) = !lock.nil? && Time.iso8601(lock["attributes"]["expiresAt"]) > now

    # The locks in the memory of one process. For one process, and for tests. With more than
    # one process, give each keeper a store that the processes share, with these three methods,
    # and make `take` atomic.
    class MemoryStore
      def initialize
        @locks = {}
        @mutex = Mutex.new
      end

      # Stores `lock` when the record has no lock, when the time of its lock ended, when the
      # holder is the same, or when `force` is true. For the same holder, the stored lock keeps
      # the `acquiredAt` of the old one. Gives the lock that the record has after the call.
      def take(lock, now, force)
        @mutex.synchronize do
          held = @locks[lock["id"]]
          held = nil unless Locks.live?(held, now)
          same = Locks.holder(held) == Locks.holder(lock)
          next copy(held) if held && !same && !force

          lock = copy(lock)
          lock["attributes"]["acquiredAt"] = held["attributes"]["acquiredAt"] if same
          @locks[lock["id"]] = lock
          copy(lock)
        end
      end

      # The lock of a record, or nil when it has none or its time ended.
      def get(id, now)
        @mutex.synchronize do
          @locks.delete(id) unless Locks.live?(@locks[id], now)
          copy(@locks[id])
        end
      end

      # Removes the lock when `holder` has it. True when it removed one.
      def drop(id, holder, now)
        @mutex.synchronize do
          next false unless Locks.live?(@locks[id], now) && Locks.holder(@locks[id]) == holder

          @locks.delete(id)
          true
        end
      end

      private

      def copy(value) = value && Marshal.load(Marshal.dump(value))
    end

    # Keeps the record locks of a Dovetail server.
    #
    #   locks = Dovetail::Locks::Keeper.new(server)
    #   locks.acquire(note, user)   # => { ok: true, lock: { ... } }
    #   locks.held_by?(note, user)  # check it before you write the record
    class Keeper
      attr_reader :server

      # `ttl`: the seconds that a lock lasts with no renew. `can_take_over`: a proc that gets
      # `(user, lock)` and says if the user can take the lock from its holder with the
      # `take-over` action of the HTTP endpoint (default: no user can). `holder_name`: a proc that
      # gives the name of a user (default: its `name`). `otel`: the OpenTelemetry API (default:
      # the `OpenTelemetry` module, when the app loaded it).
      def initialize(server, store: MemoryStore.new, clock: -> { Time.now }, ttl: 30, can_take_over: nil,
                     holder_name: nil, otel: :default)
        @server = server
        @store = store
        @clock = clock
        @ttl = ttl
        @can_take_over = can_take_over
        @holder_name = holder_name || method(:name_of)
        @otel = otel == :default ? (::OpenTelemetry if defined?(::OpenTelemetry)) : otel
        @stop = server.snapshot do |room, _user|
          match = /\Alock:([^:]+):(.+)\z/m.match(room)
          lock = match && get("type" => match[1], "id" => match[2])
          lock && [{ "data" => lock }]
        end
      end

      # Takes the lock of a record for `user`, or renews it. Gives `{ ok:, lock: }`: with
      # `ok: false`, `lock` is the lock of the other user.
      def acquire(target, user) = take("acquire", target, user, false)

      # Takes the lock for `user`, also from another holder. It does not ask `can_take_over`.
      def take_over(target, user) = take("take-over", target, user, true)

      # Gives the lock back. False when `user` does not have it.
      def release(target, user)
        target = Locks.identifier(target)
        id = Locks.id(target)
        traced("release", id) do
          dropped = @store.drop(id, user_id(user), @clock.call)
          @server.remove(Locks.room(target), { "type" => TYPE, "id" => id }) if dropped
          [dropped, dropped ? "released" : "not-held"]
        end
      end

      # The lock of a record now, or nil.
      def get(target)
        now = @clock.call
        sent(@store.get(Locks.id(target), now), now)
      end

      # True when `user` has the lock of the record.
      def held_by?(target, user) = Locks.holder(@store.get(Locks.id(target), @clock.call)) == user_id(user)

      # True when the host lets `user` take the lock of the record over.
      def can_take_over?(target, user) = @can_take_over&.call(user, get(target)) == true

      # Removes the snapshot provider.
      def stop = @stop.call

      private

      def take(action, target, user, force)
        target = Locks.identifier(target)
        id = Locks.id(target)
        traced(action, id) do
          now = @clock.call
          holder = user_id(user)
          before = force ? @store.get(id, now) : nil
          wanted = { "type" => TYPE, "id" => id, "attributes" => {
            "acquiredAt" => Locks.iso(now), "expiresAt" => Locks.iso(now + @ttl), "ttl" => (@ttl * 1000).round,
            "holderName" => @holder_name.call(user), "traceparent" => active_trace
          }, "relationships" => { "holder" => { "data" => { "type" => "user", "id" => holder } },
                                  "target" => { "data" => target } } }
          lock = sent(@store.take(wanted, now, force), now)
          next [{ ok: false, lock: lock }, "locked"] unless Locks.holder(lock) == holder

          # A copy, because the feed log of the server keeps the document.
          @server.publish(Locks.room(target), { "data" => Marshal.load(Marshal.dump(lock)) })
          renewed = lock["attributes"]["acquiredAt"] != wanted["attributes"]["acquiredAt"]
          taken = before && Locks.holder(before) != holder
          [{ ok: true, lock: lock }, if taken then "taken" elsif renewed then "renewed" else "acquired" end]
        end
      end

      # The lock as it goes out: `ttl` is the time that is left now, in ms.
      def sent(lock, now)
        return nil unless lock

        left = ((Time.iso8601(lock["attributes"]["expiresAt"]) - now) * 1000).round
        lock.merge("attributes" => lock["attributes"].merge("ttl" => [left, 0].max))
      end

      def user_id(user)
        (user.respond_to?(:id) ? user.id : user[:id] || user["id"]).to_s
      end

      def name_of(user)
        name = if user.respond_to?(:name) then user.name
               elsif user.respond_to?(:[]) then user[:name] || user["name"]
               end
        name&.to_s
      end

      # Runs an action in a span. The block gives its result and the outcome for the span.
      def traced(action, id)
        return yield.first unless @otel

        attributes = { "dovetail.lock.id" => id }
        @otel.tracer_provider.tracer("dovetail").in_span("lock #{action}", attributes: attributes) do |span|
          result, outcome = yield
          span.set_attribute("dovetail.lock.outcome", outcome)
          result
        end
      end

      def active_trace
        return nil unless @otel

        carrier = {}
        @otel.propagation.inject(carrier)
        carrier["traceparent"]
      end
    end
  end

  # The HTTP endpoint of the record locks as a Rack app, as the Node server has it:
  #
  #   POST /   { "action": "acquire" | "release" | "take-over", "target": { "type": ..., "id": ... } }
  #
  # The user comes from the `Authorization: Bearer <token>` header and the `authenticate` hook.
  # The user must be able to write to the lock room (the `authorize` hook). The answer is 200 with
  # the lock (`data`, null after a release), or 409 with the lock of the other user (`meta.lock`).
  class LocksApp
    JSON_API = { "content-type" => "application/vnd.api+json" }.freeze
    MAX_BODY = 4096
    TITLES = { 400 => "Bad request", 401 => "Unauthorized", 403 => "Forbidden", 405 => "Method not allowed",
               413 => "Content too large" }.freeze

    # `locks` is a Dovetail::Locks::Keeper, or a proc that gives it.
    def initialize(locks)
      @locks = locks
    end

    def call(env)
      return refuse(405) unless env["REQUEST_METHOD"] == "POST"

      locks = @locks.respond_to?(:call) ? @locks.call : @locks
      header = env["HTTP_AUTHORIZATION"].to_s
      user = locks.server.authenticate(header.start_with?("Bearer ") ? header.delete_prefix("Bearer ") : nil)
      return refuse(401) unless user

      text = env["rack.input"]&.read(MAX_BODY + 1).to_s
      return refuse(413) if text.bytesize > MAX_BODY

      action, target = request(text)
      return refuse(400) unless target
      return refuse(403) unless locks.server.allows?(user, Locks.room(target), "write")

      run(locks, action, target, user)
    end

    private

    # The action and the target of a body, or nil when it is not valid. A type has no colon, so
    # the lock id is clear.
    def request(text)
      body = JSON.parse(text)
      return nil unless body.is_a?(Hash) && Locks::ACTIONS.include?(body["action"]) && body["target"].is_a?(Hash)

      type, id = body["target"].values_at("type", "id")
      return nil unless type.is_a?(String) && id.is_a?(String) && !type.empty? && !id.empty?
      return nil if type.include?(":") || type.size + id.size > 512

      [body["action"], { "type" => type, "id" => id }]
    rescue JSON::ParserError
      nil
    end

    def run(locks, action, target, user)
      if action == "release"
        return answer(200, { "data" => nil }) if locks.release(target, user)

        held = locks.get(target)
        return held ? locked(held) : answer(200, { "data" => nil })
      end
      return refuse(403) if action == "take-over" && !locks.can_take_over?(target, user)

      result = action == "acquire" ? locks.acquire(target, user) : locks.take_over(target, user)
      result[:ok] ? answer(200, { "data" => result[:lock] }) : locked(result[:lock])
    end

    def locked(lock)
      answer(409, { "errors" => [{ "status" => "409", "code" => "locked", "title" => "Another user has the lock" }],
                    "meta" => { "lock" => lock } })
    end

    def answer(status, body) = [status, JSON_API.dup, [JSON.generate(body)]]
    def refuse(status) = answer(status, { "errors" => [{ "status" => status.to_s, "title" => TITLES[status] }] })
  end
end
