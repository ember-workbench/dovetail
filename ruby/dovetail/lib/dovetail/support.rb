# frozen_string_literal: true

require "json"
require "securerandom"
require "time"

module Dovetail
  # Support chat: a customer talks with the support agents of the app. A conversation and its
  # messages are resources in the store feed, so they work on each transport. The customer reads
  # them in the own per-user room, and the agents read them in rooms that only an agent can join.
  # A client writes with an HTTP request (`Dovetail::SupportApp`).
  module Support
    CONVERSATION_TYPE = "support-conversation"
    MESSAGE_TYPE = "support-message"
    # What a client asks. `start` makes a conversation with its first message.
    ACTIONS = %w[start send close reopen assign read].freeze
    STATES = %w[open closed].freeze
    # Who wrote a message. A `system` message tells an event, as "closed".
    ROLES = %w[customer agent system].freeze
    # The events that a `system` message tells.
    EVENTS = %w[closed reopened assigned].freeze
    # The most characters of the body of a message.
    MAX_BODY = 5000
    # The most characters of the subject of a conversation.
    MAX_SUBJECT = 200
    # The room of the agents: each conversation goes there. Only an agent can join it.
    INBOX_ROOM = "support-inbox"
    ROOM_PREFIX = "support:"
    # The most characters of a message on its conversation.
    EXCERPT = 140
    NOT_FOUND = "There is no such conversation"

    # A request that the support chat refuses. `status` is the HTTP status of the answer.
    class Error < StandardError
      attr_reader :status

      def initialize(status, message)
        super(message)
        @status = status
      end
    end

    module_function

    # The room of one conversation, for the agents. The customer reads the own per-user room.
    def room(conversation_id)
      raise ArgumentError, "dovetail: a support room needs a conversation id" if conversation_id.to_s.empty?

      "#{ROOM_PREFIX}#{conversation_id}"
    end

    # True for the inbox room and for the room of a conversation: the rooms of the agents.
    def room?(room) = room == INBOX_ROOM || room.start_with?(ROOM_PREFIX)

    # The rule of the rooms of the agents, for `Dovetail::Server#guard`: only an agent can join
    # them, and no user can write to them. `agent` is a callable that gets a user, or nil.
    def guard(agent)
      lambda do |user, room, action|
        next nil unless Support.room?(room)

        action == "join" && !user.nil? && agent&.call(user) == true
      end
    end

    def iso(time) = time.utc.strftime("%Y-%m-%dT%H:%M:%S.%LZ")

    # The conversations in the memory of one process. For one process, and for tests. With more
    # than one process, give each desk a store that the processes share, with these six methods.
    class MemoryStore
      def initialize
        @conversations = {}
        @messages = Hash.new { |hash, id| hash[id] = [] }
        @mutex = Mutex.new
      end

      def conversation(id) = @mutex.synchronize { copy(@conversations[id]) }

      # Stores a new conversation, or the new state of a conversation.
      def save_conversation(conversation)
        @mutex.synchronize { @conversations[conversation["id"]] = copy(conversation) }
        nil
      end

      # The newest conversation of a customer.
      def latest(customer_id)
        @mutex.synchronize do
          copy(@conversations.values.reverse_each.find { |found| customer_of(found) == customer_id })
        end
      end

      # The conversations, the one with the newest message first. `limit` is the most to give.
      def inbox(limit)
        @mutex.synchronize do
          newest = @conversations.values.each_with_index.sort do |(a, i), (b, j)|
            order = time_of(b) <=> time_of(a)
            order.zero? ? j <=> i : order
          end
          newest.first([limit, 0].max).map { |found, _index| copy(found) }
        end
      end

      def add_message(message)
        id = message["relationships"]["conversation"]["data"]["id"]
        @mutex.synchronize { @messages[id] << copy(message) }
        nil
      end

      # The last `limit` messages of a conversation, the oldest first.
      def messages(conversation_id, limit)
        @mutex.synchronize do
          all = @messages.fetch(conversation_id, [])
          (limit.positive? ? all.last(limit) : []).map { |message| copy(message) }
        end
      end

      private

      def customer_of(conversation) = conversation["relationships"]["customer"]["data"]["id"]

      def time_of(conversation)
        conversation["attributes"]["lastMessageAt"] || conversation["attributes"]["createdAt"]
      end

      def copy(value) = value && Marshal.load(Marshal.dump(value))
    end

    # The support desk of a Dovetail server.
    #
    #   desk = Dovetail::Support::Desk.new(server, agent: ->(user) { user.staff? })
    #   desk.start(customer: user, body: "My export is empty")
    class Desk
      attr_reader :server

      # `agent`: a callable that gets a user and says if the user is a support agent. An agent
      # reads and answers each conversation (default: no user is an agent). `id`: a proc that
      # makes the id of a conversation and of a message. `name_of`: a proc that gives the name of
      # a user (default: its `name`). `on_message`: a callable that gets `(message, conversation)`
      # for each message of a customer or of an agent after it is stored, as to send an email to
      # a customer that is away. An error of it goes to `on_error`, and the message stays.
      # `history`: the most messages that a member that joins gets for one conversation.
      # `inbox_size`: the most conversations that an agent that joins the inbox gets. `otel`: the
      # OpenTelemetry API (default: the `OpenTelemetry` module, when the app loaded it).
      def initialize(server, store: MemoryStore.new, clock: -> { Time.now }, id: -> { SecureRandom.uuid },
                     agent: nil, name_of: nil, on_message: nil, on_error: nil, history: 200, inbox_size: 200,
                     otel: :default)
        @server = server
        @store = store
        @clock = clock
        @make_id = id
        @agent = agent
        @name_of = name_of || method(:default_name)
        @on_message = on_message
        @on_error = on_error
        @history = history
        @inbox_size = inbox_size
        @otel = otel == :default ? (::OpenTelemetry if defined?(::OpenTelemetry)) : otel
        @stop_guard = server.guard(&Support.guard(method(:agent?)))
        @stop_snapshot = server.snapshot { |room, user| snapshot_of(room, user) }
      end

      # Starts a conversation of a customer with its first message. When the customer has an open
      # conversation, the message goes into that one. It gives `{ conversation:, message: }`.
      def start(customer:, body:, subject: nil)
        open = @store.latest(user_id(customer))
        open = nil unless open && open["attributes"]["state"] == "open"
        id = open ? open["id"] : @make_id.call
        traced("start", id) do |span|
          span&.set_attribute("dovetail.support.role", "customer")
          text = body_of(body)
          conversation = open || new_conversation(id, customer, subject)
          { conversation: conversation, message: say(conversation, customer, "customer", text) }
        end
      end

      # Adds a message of the customer or of an agent to an open conversation. `author` is the
      # customer of the conversation, or an agent. The HTTP action is `send`.
      def send_message(conversation_id:, author:, body:)
        traced("send", conversation_id) do |span|
          conversation, role = found(conversation_id, author, span)
          raise Error.new(422, "The conversation is closed") if conversation["attributes"]["state"] == "closed"

          say(conversation, author, role, body_of(body))
        end
      end

      # Closes a conversation. The customer can, and each agent.
      def close(id, user) = change_state("close", id, user)

      # Opens a closed conversation again.
      def reopen(id, user) = change_state("reopen", id, user)

      # Gives a conversation to an agent: to `agent` itself, to another agent (`to: other`), or
      # to no agent (`to: nil`). Only an agent can.
      def assign(id, agent, to: agent)
        traced("assign", id) do |span|
          conversation, role = found(id, agent, span)
          raise Error.new(403, "Only an agent can do this") unless role == "agent"
          raise Error.new(422, "The user is not an agent") unless to.nil? || agent?(to)

          assignee = conversation["relationships"]["assignee"]
          next conversation if (assignee["data"] && assignee["data"]["id"]) == (to && user_id(to))

          assignee["data"] = to && { "type" => "user", "id" => user_id(to) }
          conversation["attributes"]["assigneeName"] = to && @name_of.call(to)
          put_conversation(conversation)
          put_message(conversation, to, "system", "", "assigned") if to
          conversation
        end
      end

      # The user read the conversation: the count of the side of the user becomes 0.
      def read(id, user)
        traced("read", id) do |span|
          conversation, role = found(id, user, span)
          count = role == "customer" ? "customerUnread" : "agentUnread"
          next conversation if conversation["attributes"][count].zero?

          conversation["attributes"][count] = 0
          put_conversation(conversation)
          conversation
        end
      end

      # The conversation with this id, or nil.
      def conversation(id) = @store.conversation(id)

      # The last messages of a conversation, the oldest first.
      def messages(id) = @store.messages(id, @history)

      # Removes the room guard and the snapshot provider.
      def stop
        @stop_guard.call
        @stop_snapshot.call
      end

      private

      def now = Support.iso(@clock.call)

      def agent?(user) = !user.nil? && @agent&.call(user) == true

      def snapshot_of(room, user)
        resources = if room == INBOX_ROOM then @store.inbox(@inbox_size)
                    elsif Support.room?(room) then with_messages(@store.conversation(room.delete_prefix(ROOM_PREFIX)))
                    elsif user && Protocol.user_room?(room) && room == Protocol.user_room(user_id(user))
                      with_messages(@store.latest(user_id(user)))
                    else []
                    end
        resources.empty? ? nil : [{ "data" => resources }]
      end

      def with_messages(conversation)
        conversation ? [conversation, *@store.messages(conversation["id"], @history)] : []
      end

      def new_conversation(id, customer, subject)
        { "type" => CONVERSATION_TYPE, "id" => id,
          "attributes" => { "subject" => subject_of(subject), "state" => "open",
                            "customerName" => @name_of.call(customer), "assigneeName" => nil,
                            "lastMessage" => nil, "lastMessageAt" => nil, "waitingOn" => "agent",
                            "customerUnread" => 0, "agentUnread" => 0, "createdAt" => now, "closedAt" => nil,
                            "traceparent" => active_trace },
          "relationships" => { "customer" => { "data" => { "type" => "user", "id" => user_id(customer) } },
                               "assignee" => { "data" => nil } } }
      end

      def trim(text) = text.to_s.sub(/\A[[:space:]]+/, "").sub(/[[:space:]]+\z/, "")

      def body_of(text)
        body = trim(text)
        raise Error.new(422, "The message is empty") if body.empty?
        raise Error.new(422, "The message has more than #{MAX_BODY} characters") if body.size > MAX_BODY

        body
      end

      def subject_of(text)
        subject = trim(text)
        raise Error.new(422, "The subject has more than #{MAX_SUBJECT} characters") if subject.size > MAX_SUBJECT

        subject.empty? ? nil : subject
      end

      # The conversation, and the side of the user in it. A user of no side gets "not found".
      def found(id, user, span)
        conversation = @store.conversation(id)
        role = if conversation.nil? then nil
               elsif conversation["relationships"]["customer"]["data"]["id"] == user_id(user) then "customer"
               elsif agent?(user) then "agent"
               end
        # The same answer as for a conversation that is not there, so a user learns nothing.
        raise Error.new(404, NOT_FOUND) unless role

        span&.set_attribute("dovetail.support.role", role)
        [conversation, role]
      end

      # Stores the new state of a conversation and sends it to the agents and to the customer.
      def put_conversation(conversation)
        @store.save_conversation(conversation)
        customer = conversation["relationships"]["customer"]["data"]["id"]
        [INBOX_ROOM, Support.room(conversation["id"]), Protocol.user_room(customer)].each do |room|
          # A copy, because the feed log of the server keeps the document.
          @server.publish(room, { "data" => Marshal.load(Marshal.dump(conversation)) })
        end
      end

      def put_message(conversation, author, role, body, event = nil)
        message = {
          "type" => MESSAGE_TYPE, "id" => @make_id.call,
          "attributes" => { "body" => body, "role" => role, "event" => event,
                            "authorName" => @name_of.call(author), "createdAt" => now,
                            "traceparent" => active_trace },
          "relationships" => { "author" => { "data" => { "type" => "user", "id" => user_id(author) } },
                               "conversation" => { "data" => { "type" => CONVERSATION_TYPE,
                                                               "id" => conversation["id"] } } }
        }
        @store.add_message(message)
        customer = conversation["relationships"]["customer"]["data"]["id"]
        [Support.room(conversation["id"]), Protocol.user_room(customer)].each do |room|
          @server.publish(room, { "data" => Marshal.load(Marshal.dump(message)) })
        end
        message
      end

      # Adds the message of a person: the conversation changes first, then the message goes out.
      def say(conversation, author, role, body)
        attributes = conversation["attributes"]
        attributes["lastMessage"] = body.size > EXCERPT ? "#{body[0, EXCERPT - 1]}…" : body
        attributes["lastMessageAt"] = now
        role == "customer" ? count_for_agents(attributes) : count_for_customer(conversation, author)
        put_conversation(conversation)
        message = put_message(conversation, author, role, body)
        tell(message, conversation)
        message
      end

      def count_for_agents(attributes)
        attributes.merge!("waitingOn" => "agent", "agentUnread" => attributes["agentUnread"] + 1,
                          "customerUnread" => 0)
      end

      def count_for_customer(conversation, author)
        attributes = conversation["attributes"]
        attributes.merge!("waitingOn" => "customer", "customerUnread" => attributes["customerUnread"] + 1,
                          "agentUnread" => 0)
        # The first agent that answers has the conversation.
        return if conversation["relationships"]["assignee"]["data"]

        conversation["relationships"]["assignee"]["data"] = { "type" => "user", "id" => user_id(author) }
        attributes["assigneeName"] = @name_of.call(author)
      end

      def tell(message, conversation)
        @on_message&.call(message, conversation)
      rescue StandardError => e
        @on_error&.call(e)
      end

      def change_state(action, id, user)
        traced(action, id) do |span|
          conversation, = found(id, user, span)
          closed = action == "close"
          attributes = conversation["attributes"]
          next conversation if (attributes["state"] == "closed") == closed

          attributes.merge!("state" => closed ? "closed" : "open", "closedAt" => closed ? now : nil,
                            "waitingOn" => closed ? nil : "agent")
          put_conversation(conversation)
          put_message(conversation, user, "system", "", closed ? "closed" : "reopened")
          conversation
        end
      end

      def user_id(user)
        (user.respond_to?(:id) ? user.id : user[:id] || user["id"]).to_s
      end

      def default_name(user)
        name = if user.respond_to?(:name) then user.name
               elsif user.respond_to?(:[]) then user[:name] || user["name"]
               end
        name&.to_s
      end

      # Runs an action in a span. A span has ids and a role only, and never the text of a message.
      def traced(action, id, &block)
        return block.call(nil) unless @otel

        attributes = { "dovetail.support.conversation" => id }
        @otel.tracer_provider.tracer("dovetail").in_span("support #{action}", attributes: attributes, &block)
      end

      def active_trace
        return nil unless @otel

        carrier = {}
        @otel.propagation.inject(carrier)
        carrier["traceparent"]
      end
    end
  end

  # The HTTP endpoint of the support chat as a Rack app, as the Node server has it:
  #
  #   POST /   { "action": "start", "body": ..., "subject": ... }
  #   POST /   { "action": "send", "conversationId": ..., "body": ... }
  #   POST /   { "action": "close" | "reopen" | "read", "conversationId": ... }
  #   POST /   { "action": "assign", "conversationId": ... }   and "assignee": null for no agent
  #
  # The user comes from the `Authorization: Bearer <token>` header and the `authenticate` hook.
  # The answer is 200 with the conversation or the message (`data`). `start` answers with the
  # conversation (`data`) and its message (`included`).
  class SupportApp
    JSON_API = { "content-type" => "application/vnd.api+json" }.freeze
    # The most bytes of a request body: the longest message in UTF-8, and the rest of the request.
    MAX_BODY = 32 * 1024
    TITLES = { 400 => "Bad request", 401 => "Unauthorized", 405 => "Method not allowed",
               413 => "Content too large" }.freeze

    # `desk` is a Dovetail::Support::Desk, or a proc that gives it.
    def initialize(desk)
      @desk = desk
    end

    def call(env)
      return refuse(405) unless env["REQUEST_METHOD"] == "POST"

      desk = @desk.respond_to?(:call) ? @desk.call : @desk
      header = env["HTTP_AUTHORIZATION"].to_s
      user = desk.server.authenticate(header.start_with?("Bearer ") ? header.delete_prefix("Bearer ") : nil)
      return refuse(401) unless user

      text = env["rack.input"]&.read(MAX_BODY + 1).to_s
      return refuse(413) if text.bytesize > MAX_BODY

      asked = parse(text)
      return refuse(400) unless asked

      asked["action"] == "start" ? start(desk, user, asked) : change(desk, user, asked)
    rescue Support::Error => e
      refuse(e.status, e.message)
    end

    private

    def parse(text)
      body = JSON.parse(text.force_encoding(Encoding::UTF_8))
      body if body.is_a?(Hash) && Support::ACTIONS.include?(body["action"])
    rescue JSON::ParserError, EncodingError
      nil
    end

    def start(desk, user, asked)
      body, subject = asked.values_at("body", "subject")
      return refuse(400) unless body.is_a?(String) && (!asked.key?("subject") || subject.is_a?(String))

      started = desk.start(customer: user, body: body, subject: subject)
      answer(200, { "data" => started[:conversation], "included" => [started[:message]] })
    end

    def change(desk, user, asked)
      id, body, action = asked.values_at("conversationId", "body", "action")
      return refuse(400) unless id.is_a?(String) && !id.empty?

      case action
      when "send"
        return refuse(400) unless body.is_a?(String)

        answer(200, { "data" => desk.send_message(conversation_id: id, author: user, body: body) })
      when "assign"
        return refuse(400) unless asked["assignee"].nil?

        answer(200, { "data" => desk.assign(id, user, to: asked.key?("assignee") ? nil : user) })
      else
        answer(200, { "data" => desk.public_send(action, id, user) })
      end
    end

    def answer(status, body) = [status, JSON_API.dup, [JSON.generate(body)]]

    def refuse(status, title = TITLES[status])
      answer(status, { "errors" => [{ "status" => status.to_s, "title" => title }] })
    end
  end
end
