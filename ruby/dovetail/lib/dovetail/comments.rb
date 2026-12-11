# frozen_string_literal: true

require "json"
require "securerandom"
require "time"

module Dovetail
  # Comments on any record: threads, changes, deletes and resolved threads. A comment is a
  # `comment` resource in the store feed, so the members of the comment room of a record see each
  # one on each transport. A client writes with an HTTP request (`Dovetail::CommentsApp`). A
  # mention and a reply make a notification.
  module Comments
    TYPE = "comment"
    ACTIONS = %w[create edit delete resolve reopen].freeze
    MAX_BODY = 10_000
    MAX_MENTIONS = 20
    # The most characters of a comment in a notification.
    EXCERPT = 280

    # A request that the comments refuse. `status` is the HTTP status of the answer.
    class Error < StandardError
      attr_reader :status

      def initialize(status, message)
        super(message)
        @status = status
      end
    end

    module_function

    # The type and the id of a record, from a hash or from an object with `type` and `id`.
    def identifier(target)
      type, id = if target.respond_to?(:to_h) && !target.respond_to?(:id)
                   hash = target.to_h.transform_keys(&:to_s)
                   [hash["type"], hash["id"]]
                 else
                   [target.respond_to?(:type) ? target.type : target.class.name.downcase, target.id]
                 end
      if type.to_s.empty? || id.to_s.empty?
        raise ArgumentError, "dovetail: a comment needs a record with a type and an id"
      end

      { "type" => type.to_s, "id" => id.to_s }
    end

    # The room of the comments of one record.
    def room(target)
      target = identifier(target)
      "comments:#{target['type']}:#{target['id']}"
    end

    def iso(time) = time.utc.strftime("%Y-%m-%dT%H:%M:%S.%LZ")

    # The comments in the memory of one process. For one process, and for tests. With more than
    # one process, give each board a store that the processes share, with these three methods.
    class MemoryStore
      def initialize
        @comments = {}
        @mutex = Mutex.new
      end

      def get(id) = @mutex.synchronize { copy(@comments[id]) }

      # Stores a new comment, or the new state of a comment.
      def save(comment)
        @mutex.synchronize { @comments[comment["id"]] = copy(comment) }
        nil
      end

      # The comments of a record, the oldest first.
      def list(target)
        @mutex.synchronize do
          @comments.values.select { |comment| comment["relationships"]["target"]["data"] == target }
                   .map { |comment| copy(comment) }
        end
      end

      private

      def copy(value) = value && Marshal.load(Marshal.dump(value))
    end

    # Keeps the comments of a Dovetail server.
    #
    #   comments = Dovetail::Comments::Board.new(server)
    #   comments.create(target: note, author: user, body: "Looks good")
    class Board
      attr_reader :server

      # `id`: a proc that makes the id of a comment. `can_moderate`: a proc that gets
      # `(user, comment)` and says if the user can change and delete the comment of another user
      # (default: no user can). `author_name`: a proc that gives the name of a user (default: its
      # `name`). `notify: false` sends no notification. `otel`: the OpenTelemetry API (default:
      # the `OpenTelemetry` module, when the app loaded it).
      def initialize(server, store: MemoryStore.new, clock: -> { Time.now }, id: -> { SecureRandom.uuid },
                     can_moderate: nil, author_name: nil, notify: true, otel: :default)
        @server = server
        @store = store
        @clock = clock
        @make_id = id
        @can_moderate = can_moderate
        @author_name = author_name || method(:name_of)
        @notify = notify
        @otel = otel == :default ? (::OpenTelemetry if defined?(::OpenTelemetry)) : otel
        @stop = server.snapshot do |room, _user|
          match = /\Acomments:([^:]+):(.+)\z/m.match(room)
          all = match ? @store.list("type" => match[1], "id" => match[2]) : []
          all.empty? ? nil : [{ "data" => all }]
        end
      end

      # Writes a comment, sends it to the comment room of the record and notifies. `parent_id`:
      # the comment that this one answers. `mentions`: the ids of the users that it mentions.
      def create(target:, author:, body:, parent_id: nil, mentions: [], id: nil)
        id ||= @make_id.call
        target = Comments.identifier(target)
        traced("create", id) do |span|
          span&.set_attribute("dovetail.comment.target", "#{target['type']}:#{target['id']}")
          text = body_of(body)
          root = root_of(parent_id, target)
          author_id = user_id(author)
          comment = {
            "type" => TYPE, "id" => id,
            "attributes" => { "body" => text, "createdAt" => now, "editedAt" => nil, "deletedAt" => nil,
                              "resolvedAt" => nil, "authorName" => @author_name.call(author),
                              "mentions" => (mentions.map(&:to_s).uniq - [author_id]).first(MAX_MENTIONS),
                              "traceparent" => active_trace },
            "relationships" => { "author" => { "data" => { "type" => "user", "id" => author_id } },
                                 "target" => { "data" => target },
                                 "parent" => { "data" => root && { "type" => TYPE, "id" => root["id"] } } }
          }
          put(comment)
          notify_of(comment, root)
          comment
        end
      end

      # Changes the body. Only the author can, or a moderator.
      def edit(id, user, body)
        change("edit", id) do |comment|
          own!(comment, user)
          raise Error.new(422, "The comment is deleted") if comment["attributes"]["deletedAt"]

          comment["attributes"].merge!("body" => body_of(body), "editedAt" => now)
        end
      end

      # Deletes a comment: its body goes, and it keeps its place in the thread.
      def remove(id, user)
        change("delete", id) do |comment|
          own!(comment, user)
          attributes = comment["attributes"]
          attributes.merge!("body" => "", "mentions" => [], "deletedAt" => attributes["deletedAt"] || now)
        end
      end

      # Resolves the thread of a first comment.
      def resolve(id, _user = nil) = resolved("resolve", id)

      # Opens a resolved thread again.
      def reopen(id, _user = nil) = resolved("reopen", id)

      # The comments of a record, the oldest first.
      def list(target) = @store.list(Comments.identifier(target))

      # The comment with this id. Raises a 404 `Error` when there is none.
      def find(id) = @store.get(id) || raise(Error.new(404, "There is no such comment"))

      # Removes the snapshot provider.
      def stop = @stop.call

      private

      def now = Comments.iso(@clock.call)

      def body_of(text)
        body = text.to_s.strip
        raise Error.new(422, "The comment is empty") if body.empty?
        raise Error.new(422, "The comment has more than #{MAX_BODY} characters") if body.size > MAX_BODY

        body
      end

      # The first comment of the thread of a parent. A thread has one level: a reply to a reply
      # goes to the first comment.
      def root_of(parent_id, target)
        return nil if parent_id.nil?

        parent = @store.get(parent_id)
        unless parent && parent["relationships"]["target"]["data"] == target
          raise Error.new(422, "The parent is not a comment of this record")
        end

        first = parent["relationships"]["parent"]["data"]
        first ? @store.get(first["id"]) : parent
      end

      def own!(comment, user)
        return if comment["relationships"]["author"]["data"]["id"] == user_id(user)
        return if @can_moderate&.call(user, comment) == true

        raise Error.new(403, "Only the author can change this comment")
      end

      def resolved(action, id)
        change(action, id) do |comment|
          if comment["relationships"]["parent"]["data"]
            raise Error.new(422, "Only the first comment of a thread can be resolved")
          end

          comment["attributes"]["resolvedAt"] = action == "resolve" ? now : nil
        end
      end

      # Changes a comment that is there, in a span.
      def change(action, id)
        traced(action, id) do |span|
          comment = find(id)
          target = comment["relationships"]["target"]["data"]
          span&.set_attribute("dovetail.comment.target", "#{target['type']}:#{target['id']}")
          yield comment
          put(comment)
        end
      end

      # Stores the new state of a comment and sends it to the room of its record.
      def put(comment)
        @store.save(comment)
        # A copy, because the feed log of the server keeps the document.
        @server.publish(Comments.room(comment["relationships"]["target"]["data"]),
                        { "data" => Marshal.load(Marshal.dump(comment)) })
        comment
      end

      def notify_of(comment, root)
        return unless @notify

        author = comment["relationships"]["author"]["data"]
        attributes = comment["attributes"]
        payload = lambda do |verb|
          { verb: verb, actor: author, target: comment["relationships"]["target"]["data"],
            attributes: { "body" => attributes["body"][0, EXCERPT], "commentId" => comment["id"],
                          "actorName" => attributes["authorName"] } }
        end
        sends = attributes["mentions"].map { |user| [user, "mentioned"] }
        first = root && root["relationships"]["author"]["data"]["id"]
        sends << [first, "replied"] if first && first != author["id"] && !attributes["mentions"].include?(first)
        sends.each do |user, verb|
          @server.notify(user, **payload.call(verb))
        rescue StandardError
          # A notification that fails does not undo the comment.
          next
        end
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

      # Runs an action in a span. A span has ids only, and never the body of a comment.
      def traced(action, id, &block)
        return block.call(nil) unless @otel

        attributes = { "dovetail.comment.id" => id }
        @otel.tracer_provider.tracer("dovetail").in_span("comment #{action}", attributes: attributes, &block)
      end

      def active_trace
        return nil unless @otel

        carrier = {}
        @otel.propagation.inject(carrier)
        carrier["traceparent"]
      end
    end
  end

  # The HTTP endpoint of the comments as a Rack app, as the Node server has it:
  #
  #   POST /   { "action": "create", "target": { "type": ..., "id": ... }, "body": ...,
  #              "parentId": ..., "mentions": [...] }
  #   POST /   { "action": "edit", "id": ..., "body": ... }
  #   POST /   { "action": "delete" | "resolve" | "reopen", "id": ... }
  #
  # The user comes from the `Authorization: Bearer <token>` header and the `authenticate` hook.
  # The user must be able to write to the comment room of the record (the `authorize` hook). The
  # answer is 200 with the comment (`data`).
  class CommentsApp
    JSON_API = { "content-type" => "application/vnd.api+json" }.freeze
    # The most bytes of a request body: the longest comment in UTF-8, and the rest of the request.
    MAX_BODY = 48 * 1024
    TITLES = { 400 => "Bad request", 401 => "Unauthorized", 403 => "Forbidden", 405 => "Method not allowed",
               413 => "Content too large" }.freeze

    # `comments` is a Dovetail::Comments::Board, or a proc that gives it.
    def initialize(comments)
      @comments = comments
    end

    def call(env)
      return refuse(405) unless env["REQUEST_METHOD"] == "POST"

      comments = @comments.respond_to?(:call) ? @comments.call : @comments
      header = env["HTTP_AUTHORIZATION"].to_s
      user = comments.server.authenticate(header.start_with?("Bearer ") ? header.delete_prefix("Bearer ") : nil)
      return refuse(401) unless user

      text = env["rack.input"]&.read(MAX_BODY + 1).to_s
      return refuse(413) if text.bytesize > MAX_BODY

      asked = parse(text)
      return refuse(400) unless asked

      asked["action"] == "create" ? create(comments, user, asked) : change(comments, user, asked)
    rescue Comments::Error => e
      refuse(e.status, e.message)
    end

    private

    def parse(text)
      body = JSON.parse(text)
      body if body.is_a?(Hash) && Comments::ACTIONS.include?(body["action"])
    rescue JSON::ParserError
      nil
    end

    # The target of a body, or nil when it is not valid. A type has no colon, so the room is clear.
    def target_of(value)
      return nil unless value.is_a?(Hash)

      type, id = value.values_at("type", "id")
      return nil unless type.is_a?(String) && id.is_a?(String) && !type.empty? && !id.empty?
      return nil if type.include?(":") || type.size + id.size > 512

      { "type" => type, "id" => id }
    end

    def create(comments, user, asked)
      target = target_of(asked["target"])
      body, parent, mentions = asked.values_at("body", "parentId", "mentions")
      valid = target && body.is_a?(String) && (parent.nil? || parent.is_a?(String)) &&
              (mentions.nil? || (mentions.is_a?(Array) && mentions.all?(String)))
      return refuse(400) unless valid
      return refuse(403) unless comments.server.allows?(user, Comments.room(target), "write")

      answer(200, { "data" => comments.create(target: target, author: user, body: body, parent_id: parent,
                                              mentions: mentions || []) })
    end

    def change(comments, user, asked)
      id, body, action = asked.values_at("id", "body", "action")
      return refuse(400) unless id.is_a?(String) && (action != "edit" || body.is_a?(String))

      room = Comments.room(comments.find(id)["relationships"]["target"]["data"])
      return refuse(403) unless comments.server.allows?(user, room, "write")

      changed = case action
                when "edit" then comments.edit(id, user, body)
                when "delete" then comments.remove(id, user)
                else comments.public_send(action, id, user)
                end
      answer(200, { "data" => changed })
    end

    def answer(status, body) = [status, JSON_API.dup, [JSON.generate(body)]]

    def refuse(status, title = TITLES[status])
      answer(status, { "errors" => [{ "status" => status.to_s, "title" => title }] })
    end
  end
end
