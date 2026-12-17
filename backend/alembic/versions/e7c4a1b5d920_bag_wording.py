"""The bag is now a shopping bag: update the launch wording where it hasn't been edited.

Revision ID: e7c4a1b5d920
Revises: 9e54607fce94
"""
from alembic import op
import sqlalchemy as sa

revision = "e7c4a1b5d920"
down_revision = "9e54607fce94"
branch_labels = None
depends_on = None

NOTE = ("A local outfit shortlist. No payment or order is collected here. Contact Lord Knows at hello@lordknows.com to order.",
        "To order, contact Lord Knows at hello@lordknows.com.")
SUB = ("Pick a size and save it to your styling bag.", "Pick a size and add it to your bag.")


def swap(key: str, field: str, old: str, new: str) -> None:
    op.get_bind().execute(sa.text(
        "update content_blocks set data = jsonb_set(data, array[:field], "
        "to_jsonb(replace(data->>:field, :old, :new))) where key = :key and data->>:field like '%' || :old || '%'"
    ).bindparams(sa.bindparam("field", type_=sa.Text), key=key, field=field, old=old, new=new))


def upgrade() -> None:
    swap("site", "bag_note", *NOTE)
    swap("shop", "sub", *SUB)


def downgrade() -> None:
    swap("site", "bag_note", *reversed(NOTE))
    swap("shop", "sub", *reversed(SUB))
