import pytest
from asgiref.sync import sync_to_async
from django.core.exceptions import ImproperlyConfigured
from dovetail_sync.server import LocalFanout
from dovetail_sync.stores import MemoryDocPersistence, MemoryFeedLog, MemoryNotificationStore

import dovetail_django
from dovetail_django.conf import build
from dovetail_django.feed import CacheFeedLog
from dovetail_django.layer import ChannelLayerFanout
from dovetail_django.notifications import ModelNotificationStore
from tests.app import hooks
from tests.app.models import User
from tests.conftest import connect, send


class TestServer:
    def test_is_one_server_for_the_process(self):
        assert dovetail_django.server() is dovetail_django.server()

    def test_keeps_the_notifications_in_the_database_by_default(self):
        server = dovetail_django.server()
        assert isinstance(server.notifications, ModelNotificationStore)
        assert isinstance(server._feed_log, MemoryFeedLog)
        assert isinstance(server._fanout, LocalFanout)

    async def test_takes_the_hooks_by_dotted_path_and_runs_a_sync_hook_in_a_thread(self, configure):
        configure(
            AUTHENTICATE="tests.app.hooks.authenticate",
            AUTHORIZE="tests.app.hooks.authorize",
            HANDLE_WRITE=hooks.handle_write,
        )
        user = await sync_to_async(User.objects.create)(name="ann")
        server = dovetail_django.server()
        session, wire = await connect(server, token="ann", room="n")
        assert session.user == user
        # The ORM refuses a query in the event loop, so the sync hook ran in a thread.
        assert hooks.calls == [("authenticate", False)]
        await send(session, {"type": "join", "id": "j2", "room": "forbidden"})
        assert (await wire.next())["code"] == "forbidden"
        op = {"op": "upsert", "document": {"data": {"type": "note", "id": "1"}}}
        await send(session, {"type": "write", "id": "w", "room": "n", "op": op})
        assert (await wire.next())["type"] == "ack"

    def test_takes_the_values_and_the_stores(self, configure):
        configure(
            LIMITS={"max_rooms": 3},
            AWARENESS_TIMEOUT=5,
            ALLOW_ANONYMOUS=True,
            NOTIFICATIONS="dovetail_sync.stores.MemoryNotificationStore",
            FEED_LOG=CacheFeedLog,
        )
        server = dovetail_django.server()
        assert server.limits["max_rooms"] == 3
        assert server._awareness_timeout == 5
        assert server._allow_anonymous is True
        assert isinstance(server.notifications, MemoryNotificationStore)
        assert isinstance(server._feed_log, CacheFeedLog)

    def test_uses_the_channel_layer_and_the_cache_for_more_than_one_process(self, configure):
        configure(CHANNEL_LAYER="default")
        server = dovetail_django.server()
        assert isinstance(server._fanout, ChannelLayerFanout)
        assert isinstance(server._feed_log, CacheFeedLog)

    def test_a_store_of_the_settings_wins_over_the_channel_layer(self, configure):
        fanout, feed_log = LocalFanout(), MemoryFeedLog()
        configure(CHANNEL_LAYER="default", FANOUT=fanout, FEED_LOG=feed_log)
        server = dovetail_django.server()
        assert (server._fanout, server._feed_log) == (fanout, feed_log)

    def test_gives_the_options_of_the_asgi_app(self, configure):
        configure()
        made = build()
        options = [made[key] for key in ("path", "socketio", "bus", "link")]
        assert options == ["/dovetail", True, None, None]
        configure(CHANNEL_LAYER="default", PATH="/live", SOCKETIO=False)
        made = build()
        assert (made["path"], made["socketio"]) == ("/live", False)
        assert made["bus"]._link is made["link"] is made["server"]._fanout._link

    def test_a_hook_of_none_is_no_hook_and_a_value_of_none_goes_to_the_server(self, configure):
        configure(AUTHORIZE=None, DOCS=None, LIMITS=None, ALLOW_ANONYMOUS=None, ON_WARNING=None)
        server = dovetail_django.server()
        assert (server._authorize, server._allow_anonymous) == (None, None)
        assert isinstance(server._docs, MemoryDocPersistence)

    def test_refuses_a_setting_that_it_does_not_know(self, configure):
        configure(AUTHORISE="tests.app.hooks.authorize")
        with pytest.raises(ImproperlyConfigured, match="AUTHORISE"):
            dovetail_django.server()

    def test_gives_the_warnings_of_the_server_to_on_warning(self, configure):
        seen = []
        configure(AUTHENTICATE=hooks.authenticate, ON_WARNING=seen.append)
        dovetail_django.server()
        assert "authorize" in seen[0]

    def test_warns_about_a_channel_layer_with_a_small_capacity(self, configure):
        seen = []
        configure(CHANNEL_LAYER="small", ON_WARNING=seen.append)
        dovetail_django.server()
        assert "capacity" in seen[0]


class Allow:
    async def __call__(self, user, room, action):
        return room == "open"


class TestHooks:
    async def test_takes_an_object_with_an_async_call(self, configure):
        configure(AUTHENTICATE=lambda token: {"id": token}, AUTHORIZE=Allow())
        session, wire = await connect(dovetail_django.server(), room="open")
        await send(session, {"type": "join", "id": "j2", "room": "closed"})
        assert (await wire.next())["code"] == "forbidden"
