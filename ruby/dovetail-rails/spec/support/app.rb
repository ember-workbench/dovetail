# frozen_string_literal: true

require "logger"
require "rails"
require "active_record/railtie"
require "action_cable/engine"
require "dovetail/rails"

# The smallest Rails app for the specs: ActiveRecord on SQLite in memory, and ActionCable.
class TestApp < Rails::Application
  config.load_defaults 7.1
  config.eager_load = false
  config.secret_key_base = "test"
  config.logger = Logger.new(nil)
  config.cache_store = :memory_store
end

ENV["DATABASE_URL"] = "sqlite3::memory:"
TestApp.initialize!
ActiveRecord::Migration.verbose = false
ActionCable.server.config.cable = { "adapter" => "async" }
ActionCable.server.config.logger = Logger.new(nil)

# Makes the tables: the notifications of the install generator, and the models of the specs.
module Migrate
  def self.up
    require "generators/dovetail/install/install_generator"
    dir = Dir.mktmpdir
    Dovetail::Generators::InstallGenerator.start(["--quiet"], destination_root: dir)
    Dir["#{dir}/db/migrate/*.rb"].each { |file| require file }
    CreateDovetailNotifications.migrate(:up)
    ActiveRecord::Schema.define do
      create_table(:notes) do |t|
        t.string :title
        t.timestamps
      end
      create_table(:comments) do |t|
        t.string :body, :author_id, :recipient_id
        t.integer :note_id
      end
    end
  end
end
Migrate.up

class Note < ActiveRecord::Base
  broadcasts_dovetail to: ->(note) { "note:#{note.id}" }, attributes: %i[title created_at updated_at]
end

class Comment < ActiveRecord::Base
  belongs_to :note
  broadcasts_dovetail to: ->(comment) { "note:#{comment.note_id}" }, type: "comment", attributes: %i[body]
  notifies_dovetail to: :recipient_id, verb: "commented",
                    actor: ->(comment) { { "type" => "user", "id" => comment.author_id } },
                    target: :note
end

# A wire in memory: it keeps each frame that the server sends.
class Wire
  attr_reader :frames

  def initialize = @frames = []
  def send_text(text) = @frames << JSON.parse(text)
  def close(*) = nil
  def next = @frames.shift
end
