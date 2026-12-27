"""ticket Draft status

Staff can open tickets by email without naming a business. Those tickets are
saved as 'draft' with no client, and move to 'open' once a business is assigned.

Revision ID: a9d4e7b2c6f1
Revises: e8a1f4c2d9b6
Create Date: 2026-12-27
"""
from alembic import op

revision = "a9d4e7b2c6f1"
down_revision = "e8a1f4c2d9b6"
branch_labels = None
depends_on = None


def upgrade():
    # Enum values are added outside the surrounding transaction (safe on every
    # PostgreSQL version). IF NOT EXISTS makes re-runs harmless.
    with op.get_context().autocommit_block():
        op.execute("ALTER TYPE ticketstatus ADD VALUE IF NOT EXISTS 'draft' BEFORE 'open'")
    op.execute("ALTER TABLE tickets ALTER COLUMN client_id DROP NOT NULL")


def downgrade():
    # Fails while any draft still has no business (assign or delete those first).
    # PostgreSQL cannot drop a single enum value; 'draft' is left in place.
    op.execute("ALTER TABLE tickets ALTER COLUMN client_id SET NOT NULL")
