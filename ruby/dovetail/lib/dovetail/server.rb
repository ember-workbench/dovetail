# frozen_string_literal: true

require "json"
require "securerandom"
require "time"
require_relative "resource"
require_relative "session"
require_relative "server/awareness_states"
require_relative "server/docs"
require_relative "server/room_rules"
require_relative "server/snapshots"

module Dovetail
  # The members of each room in this process. A Rails app uses `Dovetail::Rails::CableFanout`,
  # so that a broadcast reaches the members in each process.
  class LocalFanout
    def initialize
      @rooms = {}
      @lock = Mutex.new
    end

    # Adds the session to the room, then calls the block. Another fanout can call the block
    # later, when the session gets the broadcasts of the room. The server sends the ack of the
    # join in the block.
    def join(session, room)
      @lock.synchronize { (@rooms[room] ||= {})[session.id] = session }
      yield
    end

    def leave(session, room)
      @lock.synchronize do
        members = @rooms[room] or next
        members.delete(session.id)
        @rooms.delete(room) if members.empty?
      end
    end

    # The rooms with members.
    def size = @lock.synchronize { @rooms.size }

    # Sends a message to each member of the room, but not to the session `except`.
    def deliver(room, message, except: nil)
      members = @lock.synchronize { @rooms.fetch(room, {}).values }
      members.each { |member| member.send_message(message) unless member.id == except }
    end
  end

  # A refusal that goes to the client as an `error` message.
  class Refusal < StandardError
    attr_reader :code

    def initialize(code, message)
      super(message)
      @code = code
    end
  end

  # The Dovetail server: sessions, rooms, the store feed, the doc relay, awareness and
  # notifications. The same rules as @dovetail-ts/server (docs/protocol.md, ADR 0012).
  #
  #   server = Dovetail::Server.new(
  #     authenticate: ->(token) { User.find_by_token(token) }, # never called with a blank token
  #     authorize: ->(user, room, action) { true },
  #     handle_write: ->(write) { { ok: true } }  # write: { user:, session:, id:, room:, op: }
  #   )
  #   session = server.connect(sink)
  #   session.receive(frame)
  class Server
    DEFAULT_LIMITS = Protocol::DEFAULT_LIMITS.merge(max_rooms: 100).freeze

    attr_reader :limits, :notifications

    # skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
    def initialize(authenticate: nil, authorize: nil, handle_write: nil, docs: MemoryDocPersistence.new,
                   merge_updates: nil, notifications: MemoryNotificationStore.new, limits: {},
                   awareness_timeout: 30, clock: -> { Time.now }, fanout: LocalFanout.new,
                   feed_log: MemoryFeedLog.new, on_error: nil, on_session_end: nil, allow_anonymous: false,
                   validate_update: nil, authorize_awareness: nil, on_warning: ->(message) { warn(message) })
      warn_without_authorize(authenticate, authorize, on_warning)
      @authenticate = authenticate
      @allow_anonymous = allow_anonymous
      @rules = RoomRules.new(authorize)
      @authorize_awareness = authorize_awareness
      @handle_write = handle_write
      @docs = Docs.new(docs, merge_updates, validate_update, method(:report))
      @notifications = notifications
      @limits = DEFAULT_LIMITS.merge(limits)
      @clock = clock
      @awareness = AwarenessStates.new(awareness_timeout, clock)
      @fanout = fanout
      @feed_log = feed_log
      @snapshots = Snapshots.new(on_error)
      @on_error = on_error
      @on_session_end = on_session_end
    end

    def warn_without_authorize(authenticate, authorize, on_warning)
      return unless authenticate && !authorize

      on_warning.call("dovetail: the server has no authorize hook, so each user can join and write each room.")
    end
    private :warn_without_authorize

    # Serves one connection.
    def connect(sink) = Session.new(self, sink)

    # The user of a token. Nil without the hook, for a token that is not valid, or on an error.
    # A missing or blank token gives nil before the hook, unless `allow_anonymous`.
    def authenticate(token)
      blank = token.nil? || token.strip.empty?
      return nil if blank && !@allow_anonymous

      @authenticate&.call(blank ? nil : token)
    rescue StandardError => e
      report(e)
      nil
    end

    # Adds a room guard: the rule of a module for its own rooms. The block gets the user, the
    # room and the action. `true` allows and `false` refuses, and the host `authorize` hook is
    # not asked. `nil` is for a room that the module does not know. The first guard that gives
    # `true` or `false` decides, after the rule of the per-user rooms. Thus a module keeps its
    # rooms private with no code of the host. It gives a proc that removes the guard.
    def guard(&) = @rules.add(&)

    # True when `user` can do `action` (`"join"` or `"write"`) in `room`: the rule of the
    # per-user rooms, then the room guards of the modules, then the host `authorize` hook. A
    # module with an HTTP endpoint uses it.
    def allows?(user, room, action) = @rules.allow?(user, room, action)

    # Adds a snapshot provider: a block that gets `(room, user)` and gives the documents that are
    # the state of the room now, or nil. A member that joins a room with no `since`, or that
    # gets `reset`, gets these documents in a feed after the ack. Thus a client that loads the
    # page later sees the state that the room has now. It gives a proc that removes the provider.
    def snapshot(&) = @snapshots.add(&)

    # Sends a JSON:API document to the store feed of a room. Gives the cursor after it.
    def publish(room, document)
      if !Protocol.user_room?(room) && notification?(document)
        raise ArgumentError, "dovetail: a notification goes only to a per-user room"
      end

      feed(room, [{ "op" => "upsert", "document" => document }])
    end

    # Sends the delete of one record to the store feed of a room. Gives the cursor after it.
    def remove(room, ref) = feed(room, [{ "op" => "delete", "ref" => ref }])

    # Makes a notification for a user, stores it and sends it to the per-user room (ADR 0009).
    def notify(user_id, verb:, actor:, target:, id: nil, attributes: {})
      notification = {
        "type" => Protocol::NOTIFICATION_TYPE,
        "id" => id || SecureRandom.uuid,
        "attributes" => attributes.transform_keys(&:to_s).merge(
          "verb" => verb, "createdAt" => now, "readAt" => nil, "seenAt" => nil, "archivedAt" => nil
        ),
        "relationships" => { "actor" => { "data" => actor }, "target" => { "data" => target } }
      }
      room = Protocol.user_room(user_id.to_s)
      check(room, [{ "op" => "upsert", "document" => { "data" => notification } }])
      @notifications.add(user_id.to_s, notification)
      publish(room, { "data" => notification })
      notification
    end

    def mark_read(user_id, id) = change(user_id, id, "readAt" => now)
    def archive(user_id, id) = change(user_id, id, "archivedAt" => now)

    # Marks each unread notification as read. Gives the count that changed.
    def mark_all_read(user_id)
      changed = @notifications.mark_all_read(user_id.to_s, now)
      ops = changed.map { |n| { "op" => "upsert", "document" => { "data" => n } } }
      ops.each_slice(@limits[:max_ops]) { |slice| feed(Protocol.user_room(user_id.to_s), slice) }
      changed.size
    end

    # Removes each awareness state that is older than the timeout. Call it from time to time.
    def sweep_awareness
      @awareness.stale.each { |room, id| clear_awareness(id, room) }
    end

    # The rooms with awareness states. @api private
    def awareness_rooms = @awareness.size

    # @api private
    def handle(session, text)
      message = {}
      begin
        result = Protocol.parse(text, from: :client, limits: @limits.slice(*Protocol::DEFAULT_LIMITS.keys))
        return session.send_message(error({}, result.error[:code], result.error[:message][0, 200])) unless result.ok?

        message = result.message
        dispatch(session, message)
      rescue Refusal => e
        session.send_message(error(message, e.code, e.message))
      rescue StandardError => e
        report(e)
        session.send_message(error(message, "internal", "Internal error."))
      end
    end

    # @api private
    def drop(session)
      rooms = session.rooms.to_a
      rooms.each { |room| leave(session, room) }
      begin
        @on_session_end&.call({ id: session.id, user: session.user, rooms: rooms })
      rescue StandardError => e
        report(e)
      end
    end

    private

    # Gives an error to the host. The hook must not stop the answer to the client.
    def report(error)
      @on_error&.call(error)
    rescue StandardError
      nil
    end

    def now = @clock.call.utc.iso8601(3)

    # True when the document has a notification resource, in `data` or in `included`.
    def notification?(document)
      [document["data"], document["included"]].flatten(1).any? do |resource|
        resource.is_a?(Hash) && resource["type"] == Protocol::NOTIFICATION_TYPE
      end
    end

    # An error names its request, or the document of a message that has no id (ADR 0045).
    def error(message, code, text)
      { "type" => "error", "code" => code, "message" => text }.tap do |e|
        e["ref"] = message["id"] if message.key?("id")
        e.merge!(message.slice("room", "doc")) if %w[doc-update doc-sync].include?(message["type"])
      end
    end

    def change(user_id, id, changes)
      changed = @notifications.update(user_id.to_s, id, changes)
      publish(Protocol.user_room(user_id.to_s), { "data" => changed }) if changed
      changed
    end

    def check(room, ops)
      result = Protocol.parse({ "type" => "feed", "room" => room, "cursor" => "c0", "ops" => ops }, from: :server)
      raise ArgumentError, "dovetail: #{result.error[:message]}" unless result.ok?
    end

    def feed(room, ops, except: nil)
      check(room, ops)
      cursor = @feed_log.append(room, ops)
      @fanout.deliver(room, { "type" => "feed", "room" => room, "cursor" => cursor, "ops" => ops }, except: except)
      cursor
    end

    def joined!(session, room)
      raise Refusal.new("not-joined", "Join the room first.") unless session.rooms.include?(room)
    end

    # A write, a doc update and a step 2 change the room, so each one needs the write right.
    def writable!(session, room)
      joined!(session, room)
      raise Refusal.new("forbidden", "You cannot write to this room.") unless allows?(session.user, room, "write")
    end

    # The method that runs each client message after `hello`. `Protocol.parse` refuses other types.
    HANDLERS = {
      "ping" => :ping, "join" => :join, "leave" => :leave_message, "write" => :write, "doc-update" => :doc_update,
      "doc-sync" => :doc_sync, "awareness" => :awareness_message
    }.freeze
    private_constant :HANDLERS

    def dispatch(session, message)
      return hello(session, message) if message["type"] == "hello"
      raise Refusal.new("invalid-message", "Send hello first.") if session.version.nil?

      handler = HANDLERS[message["type"]]
      __send__(handler, session, message) if handler
    end

    def ping(session, message) = session.send_message("type" => "pong", "ref" => message["id"])

    def leave_message(session, message)
      leave(session, message["room"])
      session.send_message("type" => "ack", "ref" => message["id"])
    end

    def doc_update(session, message)
      room, doc, update = message.values_at("room", "doc", "update")
      writable!(session, room)
      @docs.add(session, room, doc, update)
      @fanout.deliver(room, { "type" => "doc-update", "room" => room, "doc" => doc, "update" => update,
                              "origin" => session.id }, except: session.id)
    end

    # Step 2 is an update. Step 1 asks for the updates.
    def doc_sync(session, message)
      return doc_update(session, message) if message["step"] == 2

      joined!(session, message["room"])
      sync(session, message["room"], message["doc"])
    end

    def awareness_message(session, message)
      joined!(session, message["room"])
      state = message["state"]
      awareness(session, message["room"], state.nil? ? nil : check_awareness(session, message["room"], state))
    end

    def hello(session, message)
      raise Refusal.new("invalid-message", "Send hello once.") unless session.version.nil?

      version = Protocol.negotiate_version(message["versions"])
      return refuse_version(session) unless version
      return unless sign_in(session, message["token"])

      session.version = version
      welcome = { "type" => "welcome", "version" => version, "session" => session.id }
      welcome["user"] = { "id" => Resource.user_id(session.user) } if session.user
      session.send_message(welcome)
    end

    def refuse_version(session)
      session.send_message("type" => "error", "code" => "unsupported-version",
                           "message" => "This server speaks the versions #{Protocol::SUPPORTED_VERSIONS.join(', ')}.")
      session.close(1002, "unsupported version")
    end

    # Gives the session its user. False when it closed the session, because the token has no user.
    def sign_in(session, token)
      return true unless @authenticate

      user = authenticate(token)
      if user
        session.user = user
        return true
      end
      session.send_message("type" => "error", "code" => "unauthorized", "message" => "The token is not valid.")
      session.close(1008, "unauthorized")
      false
    end

    def join(session, message)
      room = message["room"]
      if !session.rooms.include?(room) && session.rooms.size >= @limits[:max_rooms]
        raise Refusal.new("rate-limited", "A connection can join #{@limits[:max_rooms]} rooms.")
      end
      raise Refusal.new("forbidden", "You cannot join this room.") unless allows?(session.user, room, "join")

      session.rooms << room
      # The ack goes out only when the session gets the broadcasts of the room, so the member
      # gets each frame after the ack.
      @fanout.join(session, room) { joined(session, room, message) }
    end

    def joined(session, room, message)
      ack = { "type" => "ack", "ref" => message["id"], "cursor" => @feed_log.cursor(room) }
      since = message["since"]
      entries = @feed_log.since(room, since[1..].to_i) if since&.match?(/\Ac\d+\z/)
      # The log cannot give each op after `since`: the client must load the room again (R11).
      ack["reset"] = true if since && entries.nil?
      session.send_message(ack)
      return send_snapshot(session, room, ack["cursor"]) unless entries

      entries.each_slice(@limits[:max_ops]) do |chunk|
        session.send_message("type" => "feed", "room" => room, "cursor" => "c#{chunk.last[0]}",
                             "ops" => chunk.map(&:last))
      end
    end

    # The state of the room now, for a member that has no cursor to replay from.
    def send_snapshot(session, room, cursor)
      return if @snapshots.empty?

      session.hold_feed(room) do
        ops = @snapshots.documents(room, session.user).map { |document| { "op" => "upsert", "document" => document } }
        ops.each_slice(@limits[:max_ops]).map do |chunk|
          { "type" => "feed", "room" => room, "cursor" => cursor, "ops" => chunk }
        end
      end
    end

    def leave(session, room)
      clear_awareness(session.id, room)
      @fanout.leave(session, room)
      session.rooms.delete(room)
    end

    def write(session, message)
      room = message["room"]
      writable!(session, room)
      return notification_write(session, message) if Protocol.user_room?(room)
      if message["op"]["op"] == "upsert" && notification?(message["op"]["document"])
        return reject(session, message, 403, "A notification goes only to a per-user room.")
      end

      result = @handle_write&.call(user: session.user, session: session.id, id: message["id"], room: room,
                                   op: message["op"]) || { ok: true }
      return ack_write(session, message, result[:document]) if result[:ok]

      session.send_message("type" => "reject", "ref" => message["id"], "status" => result[:status],
                           "errors" => result[:errors])
    end

    # Feeds an accepted write to the other members, with the document of the host when there is one.
    def ack_write(session, message, document)
      op = document ? { "op" => "upsert", "document" => document } : message["op"]
      cursor = feed(message["room"], [op], except: session.id)
      ack = { "type" => "ack", "ref" => message["id"], "cursor" => cursor }
      ack["document"] = document if document
      session.send_message(ack)
    end

    # A write to the own per-user room changes the read, seen and archived times only.
    def notification_write(session, message)
      data = notification_of(message["op"])
      return reject(session, message, 422, "A per-user room takes only notification upserts.") unless data

      changed = set_times(Resource.user_id(session.user), data)
      return reject(session, message, 404, "Not found") unless changed

      document = { "data" => changed }
      cursor = feed(message["room"], [{ "op" => "upsert", "document" => document }], except: session.id)
      session.send_message("type" => "ack", "ref" => message["id"], "cursor" => cursor, "document" => document)
    end

    # The notification of an upsert, or nil for another op or another document.
    def notification_of(op)
      data = op["document"]["data"] if op["op"] == "upsert"
      data if data.is_a?(Hash) && data["type"] == Protocol::NOTIFICATION_TYPE
    end

    # Writes the new times of a notification, and gives the stored notification, or nil when there
    # is none. A time goes from nil to a value only once. So a queued write with old values does not
    # undo a newer change (for example, a mark read with `archivedAt: nil` after an archive).
    def set_times(user, data)
      stored = @notifications.get(user, data["id"]) or return
      changes = (data["attributes"] || {}).slice("readAt", "seenAt", "archivedAt").select do |key, value|
        value.is_a?(String) && stored["attributes"][key].nil?
      end
      @notifications.update(user, data["id"], changes)
    end

    def reject(session, message, status, title)
      session.send_message("type" => "reject", "ref" => message["id"], "status" => status,
                           "errors" => [{ "status" => status.to_s, "title" => title }])
    end

    def sync(session, room, doc)
      @docs.updates(room, doc).each do |update|
        session.send_message("type" => "doc-sync", "room" => room, "doc" => doc, "step" => 2, "update" => update)
      end
    end

    # The state to relay: the one of `authorize_awareness`, or the state with the user id.
    def check_awareness(session, room, state)
      if @authorize_awareness
        checked = @authorize_awareness.call(session.user, room, state)
        raise Refusal.new("forbidden", "You cannot send this awareness state.") unless checked.is_a?(Hash)

        return checked
      end
      return state unless session.user && state["user"].is_a?(Hash)

      # The name and the other fields are client data. Only the id comes from the server.
      state.merge("user" => state["user"].merge("id" => Resource.user_id(session.user)))
    end

    def awareness(session, room, state)
      return clear_awareness(session.id, room) if state.nil?

      @awareness.set(room, session.id, state)
      @fanout.deliver(room, { "type" => "awareness", "room" => room, "clientId" => session.id, "state" => state },
                      except: session.id)
    end

    def clear_awareness(session_id, room)
      return unless @awareness.delete(room, session_id)

      @fanout.deliver(room, { "type" => "awareness", "room" => room, "clientId" => session_id, "state" => nil },
                      except: session_id)
    end
  end
end
