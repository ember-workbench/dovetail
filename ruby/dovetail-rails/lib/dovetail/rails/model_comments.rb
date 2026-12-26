# frozen_string_literal: true

module Dovetail
  module Rails
    # The board of `Dovetail::Rails.comments`: a record can be a model, and its type is then the
    # JSON:API type of the model (`note` for `Note`).
    class ModelComments < Dovetail::Comments::Board
      def create(target:, **) = super(target: Model.identifier(target), **)
      def list(target) = super(Model.identifier(target))
    end
  end
end
