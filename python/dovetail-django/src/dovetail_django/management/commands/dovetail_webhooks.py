"""``manage.py dovetail_webhooks``: the worker of the webhook outbox."""

from __future__ import annotations

import time
from typing import Any

from django.core.management.base import BaseCommand

from dovetail_django import webhooks


class Command(BaseCommand):
    help = "Sends the webhook deliveries that are due, again and again. Run one next to the web server."

    def add_arguments(self, parser: Any) -> None:
        parser.add_argument("--interval", type=float, default=5, help="The seconds between two looks.")
        parser.add_argument("--once", action="store_true", help="Look one time, and stop.")

    def handle(self, *args: Any, interval: float, once: bool, **options: Any) -> None:
        while True:
            sent = webhooks.run_due()
            removed = webhooks.sweep()
            if options.get("verbosity", 1) > 1:
                self.stdout.write(f"dovetail: {sent} attempts, {removed} expired deliveries removed")
            if once:
                return
            time.sleep(interval)
