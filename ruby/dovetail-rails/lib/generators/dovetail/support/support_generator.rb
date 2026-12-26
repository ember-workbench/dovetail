# frozen_string_literal: true

require "rails/generators"
require "rails/generators/active_record"

module Dovetail
  module Generators
    # `rails generate dovetail:support` writes the migration of the support chat tables.
    class SupportGenerator < ::Rails::Generators::Base
      include ::Rails::Generators::Migration

      source_root File.expand_path("templates", __dir__)

      def self.next_migration_number(dirname) = ::ActiveRecord::Generators::Base.next_migration_number(dirname)

      def create_migration_file
        migration_template "create_dovetail_support.rb.tt", "db/migrate/create_dovetail_support.rb"
      end
    end
  end
end
