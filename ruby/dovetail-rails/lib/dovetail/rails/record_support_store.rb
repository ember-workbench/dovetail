# frozen_string_literal: true

require "active_record"

module Dovetail
  module Rails
    # A row of `dovetail_support_conversations` (`rails generate dovetail:support`).
    class SupportConversationRecord < ActiveRecord::Base
      self.table_name = "dovetail_support_conversations"
    end

    # A row of `dovetail_support_messages`.
    class SupportMessageRecord < ActiveRecord::Base
      self.table_name = "dovetail_support_messages"
    end

    # The support chat in the database, so each process has the same conversations. It has the
    # methods of `Dovetail::Support::MemoryStore`.
    class RecordSupportStore
      def conversation(id) = resource(SupportConversationRecord.find_by(uid: id))

      def save_conversation(conversation)
        attributes = conversation["attributes"]
        record = SupportConversationRecord.find_or_initialize_by(uid: conversation["id"])
        record.created_at ||= Time.current
        record.update!(customer_id: conversation["relationships"]["customer"]["data"]["id"],
                       last_message_at: attributes["lastMessageAt"] || attributes["createdAt"],
                       payload: JSON.generate(conversation))
        nil
      rescue ActiveRecord::RecordNotUnique
        # Two processes made the same conversation at the same time: the second one stores its state.
        retry
      end

      # The newest conversation of a customer.
      def latest(customer_id)
        resource(SupportConversationRecord.where(customer_id: customer_id.to_s).order(id: :desc).first)
      end

      # The conversations, the one with the newest message first.
      def inbox(limit)
        return [] unless limit.positive?

        SupportConversationRecord.order(last_message_at: :desc, id: :desc).limit(limit)
                                 .map { |record| resource(record) }
      end

      def add_message(message)
        SupportMessageRecord.create!(uid: message["id"], payload: JSON.generate(message), created_at: Time.current,
                                     conversation_uid: message["relationships"]["conversation"]["data"]["id"])
        nil
      end

      # The last `limit` messages of a conversation, the oldest first.
      def messages(conversation_id, limit)
        return [] unless limit.positive?

        SupportMessageRecord.where(conversation_uid: conversation_id).order(id: :desc).limit(limit)
                            .map { |record| resource(record) }.reverse
      end

      private

      def resource(record) = record && JSON.parse(record.payload)
    end
  end
end
