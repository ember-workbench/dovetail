# frozen_string_literal: true

require "active_record"

module Dovetail
  module Rails
    # A row of `dovetail_audit_events` (`rails generate dovetail:audit`).
    class AuditEventRecord < ActiveRecord::Base
      self.table_name = "dovetail_audit_events"
    end

    # A room of an event: a row of `dovetail_audit_event_rooms`.
    class AuditEventRoomRecord < ActiveRecord::Base
      self.table_name = "dovetail_audit_event_rooms"
    end

    # The audit trail in the database, so each process has the same chains. It has the methods
    # of `Dovetail::Audit::MemoryStore`. The unique index of the chain refuses a second event at
    # one place, and the trail then makes the event again.
    class RecordAuditStore
      def last(target)
        resource(chain_of(target).order(seq: :desc).first)
      end

      def append(event, rooms)
        target = event["relationships"]["target"]["data"]
        AuditEventRecord.transaction(requires_new: true) do
          record = AuditEventRecord.create!(uid: event["id"], target_type: target["type"], target_id: target["id"],
                                            seq: event["attributes"]["seq"], payload: JSON.generate(event),
                                            created_at: Time.current)
          rooms.each { |room| AuditEventRoomRecord.create!(room: room, event_id: record.id) }
        end
      rescue ActiveRecord::RecordNotUnique
        raise Dovetail::Audit::Conflict
      end

      def list(room, limit: 50, before: nil)
        rows = AuditEventRecord.where(id: AuditEventRoomRecord.where(room: room).select(:event_id)).order(id: :desc)
        if before
          anchor = AuditEventRecord.find_by(uid: before) or return []
          rows = rows.where(id: ...anchor.id)
        end
        rows.limit(limit.to_i.clamp(1, 500)).map { |record| resource(record) }
      end

      def chain(target) = chain_of(target).order(:seq).map { |record| resource(record) }

      private

      def chain_of(target)
        type, id = Dovetail::Audit.identifier(target).values_at("type", "id")
        AuditEventRecord.where(target_type: type, target_id: id)
      end

      def resource(record) = record && JSON.parse(record.payload)
    end
  end
end
