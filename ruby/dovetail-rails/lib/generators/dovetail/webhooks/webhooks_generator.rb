# frozen_string_literal: true

require "rails/generators"
require "rails/generators/active_record"

module Dovetail
  module Generators
    # `rails generate dovetail:webhooks` writes the migration of the webhook tables.
    class WebhooksGenerator < ::Rails::Generators::Base
      include ::Rails::Generators::Migration

      source_root File.expand_path("templates", __dir__)

      def self.next_migration_number(dirname) = ::ActiveRecord::Generators::Base.next_migration_number(dirname)

      def create_migration_file
        migration_template "create_dovetail_webhooks.rb.tt", "db/migrate/create_dovetail_webhooks.rb"
      end
    end
  end
end
