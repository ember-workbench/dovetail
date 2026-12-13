# frozen_string_literal: true

require_relative "lib/dovetail/version"

Gem::Specification.new do |spec|
  spec.name = "dovetail"
  spec.version = Dovetail::VERSION
  spec.authors = ["Joe Gaudet"]
  spec.email = ["joe@joegaudet.com"]

  spec.summary = "Real-time and offline sync for Ruby: the Dovetail protocol, rooms and the store feed for Rack."
  spec.homepage = "https://ember-workbench.dev/dovetail/"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.3"

  spec.metadata["source_code_uri"] = "https://github.com/ember-workbench/dovetail/tree/main/ruby/dovetail"
  spec.metadata["bug_tracker_uri"] = "https://github.com/ember-workbench/dovetail/issues"
  spec.metadata["rubygems_mfa_required"] = "true"

  spec.files = Dir["lib/**/*.rb", "LICENSE", "README.md"]
  spec.require_paths = ["lib"]
end
