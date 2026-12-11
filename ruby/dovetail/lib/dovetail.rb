# frozen_string_literal: true

require_relative "dovetail/version"
require_relative "dovetail/protocol"
require_relative "dovetail/stores"
require_relative "dovetail/server"
require_relative "dovetail/notifications_app"
require_relative "dovetail/jobs"
require_relative "dovetail/audit"
require_relative "dovetail/locks"
require_relative "dovetail/comments"
require_relative "dovetail/ai"
require_relative "dovetail/webhooks"
require_relative "dovetail/tiles"
require_relative "dovetail/support"

# Real-time and offline sync. See https://ember-workbench.dev/dovetail/.
module Dovetail
  # The newest version of the wire protocol (docs/protocol.md) that this gem speaks.
  PROTOCOL_VERSION = 1
end
