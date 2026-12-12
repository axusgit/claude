"""time entry work range: optional work_end (logged_at = work start when set)

Revision ID: b7c8d9e0f1a2
Revises: a1c2e3f4b5d6
Create Date: 2026-12-12
"""
from alembic import op
import sqlalchemy as sa

revision = "b7c8d9e0f1a2"
down_revision = "a1c2e3f4b5d6"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("time_entries", sa.Column("work_end", sa.DateTime(timezone=True), nullable=True))


def downgrade():
    op.drop_column("time_entries", "work_end")
