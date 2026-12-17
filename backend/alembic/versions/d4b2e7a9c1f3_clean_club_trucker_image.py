"""Girls' Club Trucker: replace the broken cap cut-out with a clean crop of the photo.

Revision ID: d4b2e7a9c1f3
Revises: c3a1f0d2e9b7
"""
import json

import sqlalchemy as sa
from alembic import op

revision = "d4b2e7a9c1f3"
down_revision = "c3a1f0d2e9b7"
branch_labels = None
depends_on = None

KEY = "web/club-trucker-cap"


def upgrade() -> None:
    conn = op.get_bind()
    if conn.execute(sa.text("select 1 from products where slug = 'club-trucker'")).first() is None:
        return  # empty database: the seed already has the new image
    mid = conn.execute(sa.text("select id from media where key = :k"), {"k": KEY}).scalar()
    if mid is None:
        mid = conn.execute(sa.text(
            "insert into media (storage, key, filename, alt, width, height, fit, variants) "
            "values ('static', :k, 'club-trucker-cap', :alt, 720, 800, 'cover', cast(:v as jsonb)) returning id"),
            {"k": KEY, "alt": "Girls’ Club Trucker in green and white, God’s Child Edition",
             "v": json.dumps({"720": "/assets/images/web/club-trucker-cap-720.webp"})}).scalar()
    # only swap if the product still uses the old cut-out (don't undo a CMS edit)
    conn.execute(sa.text(
        "update products set image_id = :mid, cutout = false where slug = 'club-trucker' "
        "and image_id = (select id from media where key = 'cutouts/club-trucker')"), {"mid": mid})
    conn.execute(sa.text("update media set width = 240, height = 267 where key = 'thumbs/club-trucker'"))


def downgrade() -> None:
    conn = op.get_bind()
    conn.execute(sa.text(
        "update products set image_id = (select id from media where key = 'cutouts/club-trucker'), cutout = true "
        "where slug = 'club-trucker'"))
