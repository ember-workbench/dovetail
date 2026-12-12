# The tables of Dovetail: the notifications, the documents and their updates.

import django.db.models.deletion
from django.db import migrations, models


class Migration(migrations.Migration):

    initial = True

    dependencies = []

    operations = [
        migrations.CreateModel(
            name="Doc",
            fields=[
                (
                    "id",
                    models.BigAutoField(
                        auto_created=True,
                        primary_key=True,
                        serialize=False,
                        verbose_name="ID",
                    ),
                ),
                ("room", models.CharField(max_length=256)),
                ("doc", models.CharField(max_length=256)),
                ("size", models.BigIntegerField(default=0)),
            ],
            options={
                "db_table": "dovetail_docs",
                "constraints": [
                    models.UniqueConstraint(
                        fields=("room", "doc"), name="dovetail_doc_name"
                    )
                ],
            },
        ),
        migrations.CreateModel(
            name="Notification",
            fields=[
                (
                    "id",
                    models.BigAutoField(
                        auto_created=True,
                        primary_key=True,
                        serialize=False,
                        verbose_name="ID",
                    ),
                ),
                ("uid", models.CharField(max_length=255)),
                ("user_id", models.CharField(max_length=255)),
                ("payload", models.TextField()),
                ("read_at", models.CharField(max_length=64, null=True)),
                ("archived_at", models.CharField(max_length=64, null=True)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
                ("updated_at", models.DateTimeField(auto_now=True)),
            ],
            options={
                "db_table": "dovetail_notifications",
                "indexes": [
                    models.Index(
                        fields=["user_id", "id"], name="dovetail_notification_user"
                    )
                ],
                "constraints": [
                    models.UniqueConstraint(
                        fields=("user_id", "uid"), name="dovetail_notification_uid"
                    )
                ],
            },
        ),
        migrations.CreateModel(
            name="DocUpdate",
            fields=[
                (
                    "id",
                    models.BigAutoField(
                        auto_created=True,
                        primary_key=True,
                        serialize=False,
                        verbose_name="ID",
                    ),
                ),
                ("body", models.TextField()),
                (
                    "document",
                    models.ForeignKey(
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="updates",
                        to="dovetail.doc",
                    ),
                ),
            ],
            options={
                "db_table": "dovetail_doc_updates",
                "indexes": [
                    models.Index(
                        fields=["document", "id"], name="dovetail_doc_update_order"
                    )
                ],
            },
        ),
    ]
