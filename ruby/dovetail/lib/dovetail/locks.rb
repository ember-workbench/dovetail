# frozen_string_literal: true

require "json"
require "time"
require_relative "endpoint"
require_relative "resource"
require_relative "telemetry"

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
    def identifier(target) = Resource.identifier(target, "dovetail: a lock needs a type and an id")

    # The id of the lock of a record: `<type>:<id>`.
    def id(target)
      target = identifier(target)
      "#{target['type']}:#{target['id']}"
    end

    # The room of the lock of one record.
    def room(target) = "lock:#{id(target)}"

    def iso(time) = Resource.iso(time)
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
          held = live(lock["id"], now)
          same = Locks.holder(held) == Locks.holder(lock)
          next copy(held) if held && !same && !force

          lock = copy(lock)
          lock["attributes"]["acquiredAt"] = held["attributes"]["acquiredAt"] if same
          @locks[lock["id"]] = lock
          copy(lock)
        end
      end

      # The lock of a record, or nil when it has none or its time ended.
      def get(id, now) = @mutex.synchronize { copy(live(id, now)) }

      # Removes the lock when `holder` has it. True when it removed one.
      def drop(id, holder, now)
        @mutex.synchronize { Locks.holder(live(id, now)) == holder && !@locks.delete(id).nil? }
      end

      private

      # The stored lock, or nil. It removes a lock whose time ended. The caller has the mutex.
      def live(id, now)
        @locks.delete(id) unless Locks.live?(@locks[id], now)
        @locks[id]
      end

      def copy(value) = Resource.copy(value)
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
      # skillsaw-exempt CQ-PARAM: Public API. Each parameter is a keyword option.
      def initialize(server, store: MemoryStore.new, clock: -> { Time.now }, ttl: 30, can_take_over: nil,
                     holder_name: nil, otel: :default)
        @server = server
        @store = store
        @clock = clock
        @ttl = ttl
        @can_take_over = can_take_over
        @holder_name = holder_name || Resource.method(:name_of)
        @telemetry = Telemetry.new(otel)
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
          dropped = @store.drop(id, Resource.user_id(user), @clock.call)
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
      def held_by?(target, user) = Locks.holder(@store.get(Locks.id(target), @clock.call)) == Resource.user_id(user)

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
          holder = Resource.user_id(user)
          before = force ? @store.get(id, now) : nil
          wanted = resource(target, user, now)
          lock = sent(@store.take(wanted, now, force), now)
          next [{ ok: false, lock: lock }, "locked"] unless Locks.holder(lock) == holder

          Resource.publish(@server, [Locks.room(target)], lock)
          [{ ok: true, lock: lock }, outcome(lock, wanted, before)]
        end
      end

      # The lock that `user` asks for.
      def resource(target, user, now)
        { "type" => TYPE, "id" => Locks.id(target), "attributes" => {
          "acquiredAt" => Locks.iso(now), "expiresAt" => Locks.iso(now + @ttl), "ttl" => (@ttl * 1000).round,
          "holderName" => @holder_name.call(user), "traceparent" => @telemetry.traceparent
        }, "relationships" => { "holder" => { "data" => Resource.user(user) }, "target" => { "data" => target } } }
      end

      # How the holder of `lock` got it. `before` is the lock that a take-over found.
      def outcome(lock, wanted, before)
        return "taken" if before && Locks.holder(before) != Locks.holder(lock)

        lock["attributes"]["acquiredAt"] == wanted["attributes"]["acquiredAt"] ? "acquired" : "renewed"
      end

      # The lock as it goes out: `ttl` is the time that is left now, in ms.
      def sent(lock, now)
        return nil unless lock

        left = ((Time.iso8601(lock["attributes"]["expiresAt"]) - now) * 1000).round
        lock.merge("attributes" => lock["attributes"].merge("ttl" => [left, 0].max))
      end

      # Runs an action in a span. The block gives its result and the outcome for the span.
      def traced(action, id)
        @telemetry.span("lock #{action}", { "dovetail.lock.id" => id }) do |span|
          result, outcome = yield
          span&.set_attribute("dovetail.lock.outcome", outcome)
          result
        end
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
    include Endpoint

    # The most bytes of a request body.
    MAX_BODY = 4096

    # `locks` is a Dovetail::Locks::Keeper, or a proc that gives it.
    def initialize(locks)
      @locks = locks
    end

    def call(env)
      serve(env, @locks, MAX_BODY) do |locks, user, (action, target)|
        next refuse(403) unless locks.server.allows?(user, Locks.room(target), "write")

        run(locks, action, target, user)
      end
    end

    private

    # The action and the target of a body, or nil when it is not valid.
    def parse(text)
      body = action_of(text, Locks::ACTIONS)
      target = body && target_of(body["target"])
      target && [body["action"], target]
    end

    def run(locks, action, target, user)
      return release(locks, target, user) if action == "release"
      return refuse(403) if action == "take-over" && !locks.can_take_over?(target, user)

      result = action == "acquire" ? locks.acquire(target, user) : locks.take_over(target, user)
      result[:ok] ? answer(200, { "data" => result[:lock] }) : locked(result[:lock])
    end

    def release(locks, target, user)
      held = locks.get(target) unless locks.release(target, user)
      held ? locked(held) : answer(200, { "data" => nil })
    end

    def locked(lock)
      answer(409, { "errors" => [{ "status" => "409", "code" => "locked", "title" => "Another user has the lock" }],
                    "meta" => { "lock" => lock } })
    end
  end
end
