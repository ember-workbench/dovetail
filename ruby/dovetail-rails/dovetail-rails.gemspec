# frozen_string_literal: true

require_relative "../dovetail/lib/dovetail/version"

Gem::Specification.new do |spec|
  spec.name = "dovetail-rails"
  spec.version = Dovetail::VERSION
  spec.authors = ["Joe Gaudet"]
  spec.email = ["joe@joegaudet.com"]

  spec.summary = "Dovetail for Rails: ActionCable, WebSocket and SSE, model broadcast, the auth hook and a generator."
  spec.homepage = "https://ember-workbench.dev/dovetail/"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.3"

  spec.metadata["source_code_uri"] = "https://github.com/ember-workbench/dovetail/tree/main/ruby/dovetail-rails"
  spec.metadata["bug_tracker_uri"] = "https://github.com/ember-workbench/dovetail/issues"
  spec.metadata["rubygems_mfa_required"] = "true"

  spec.files = Dir["lib/**/*.{rb,tt}", "LICENSE", "README.md"]
  spec.require_paths = ["lib"]

  spec.add_dependency "actioncable", ">= 7.1", "< 9"
  spec.add_dependency "concurrent-ruby", ">= 1.1"
  spec.add_dependency "dovetail", Dovetail::VERSION
  # The WebSocket and SSE endpoints read and write their sockets with nio4r and
  # websocket-driver. ActionCable needs both gems too.
  spec.add_dependency "nio4r", ">= 2.0"
  spec.add_dependency "railties", ">= 7.1", "< 9"
  spec.add_dependency "websocket-driver", ">= 0.6.1"
end
