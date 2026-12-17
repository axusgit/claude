"""ticket priority Question

Adds the 'question' value to the ticketpriority enum, ordered below 'low'.
For general questions rather than problems; clients can raise it later.

Revision ID: e8a1f4c2d9b6
Revises: b7c8d9e0f1a2
Create Date: 2026-12-17
"""
from alembic import op

revision = "e8a1f4c2d9b6"
down_revision = "b7c8d9e0f1a2"
branch_labels = None
depends_on = None


def upgrade():
    # Add the enum value outside the surrounding transaction (safe on every
    # PostgreSQL version). IF NOT EXISTS makes re-runs harmless.
    with op.get_context().autocommit_block():
        op.execute("ALTER TYPE ticketpriority ADD VALUE IF NOT EXISTS 'question' BEFORE 'low'")


def downgrade():
    # PostgreSQL cannot drop a single enum value; 'question' is left in place.
    pass
