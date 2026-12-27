from sqlalchemy import Column, Integer, String, Text, Enum, ForeignKey, DateTime, Date, Float, Boolean
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func
import enum
from app.database import Base


class TicketStatus(str, enum.Enum):
    draft = "draft"         # opened by staff email, no business assigned yet
    open = "open"
    in_progress = "in_progress"
    waiting = "waiting"
    on_hold = "on_hold"
    scheduled = "scheduled"
    closed = "closed"


# Human labels for status, used where a value is shown to clients (e.g. the
# status-change line in notification emails) so they read "On hold", not "on_hold".
STATUS_LABELS = {
    "draft": "Draft",
    "open": "Open",
    "in_progress": "In progress",
    "waiting": "Waiting on client",
    "on_hold": "On hold",
    "scheduled": "Scheduled",
    "closed": "Closed",
}


def status_label(s) -> str:
    """Human label for a status value/enum (e.g. on_hold -> 'On hold')."""
    v = s.value if hasattr(s, "value") else (s or "")
    v = str(v).lower()
    return STATUS_LABELS.get(v, v.replace("_", " ").capitalize())


class TicketPriority(str, enum.Enum):
    question = "question"   # a general question, below low
    low = "low"
    medium = "medium"
    high = "high"
    critical = "critical"


class TicketType(str, enum.Enum):
    standard = "standard"   # < 8 hours
    sow = "sow"             # >= 8 hours / project work


class TicketOrigin(str, enum.Enum):
    """Where the ticket came from. The reporter_user_id still records *which* client
    person it's for; this records the channel/who originated it -- so a ticket an Axus
    tech opens proactively is distinguishable from one the client raised."""
    client_portal = "client_portal"   # client submitted it via the portal
    client_email = "client_email"     # arrived by email
    client_phone = "client_phone"     # phoned in, logged by a tech
    axus_tech = "axus_tech"           # Axus-initiated / proactive
    monitoring = "monitoring"         # raised from a monitoring alert


# Allowed origin values (stored as plain strings) and their display labels.
TICKET_ORIGINS = {
    "client_portal": "Client · Portal",
    "client_email": "Client · Email",
    "client_phone": "Client · Phone",
    "axus_tech": "Axus Tech",
    "monitoring": "Monitoring / Alert",
}


# Display labels for priority. The stored value "medium" is shown as "Normal"
# everywhere (UI + emails). "low" is kept so legacy rows still render, but it is no
# longer offered as a choice when creating or changing a ticket.
PRIORITY_LABELS = {"question": "Question", "low": "Low", "medium": "Normal", "high": "High", "critical": "Critical"}


def priority_label(p) -> str:
    """Human label for a priority value/enum (e.g. medium -> 'Normal')."""
    v = p.value if hasattr(p, "value") else (p or "")
    v = str(v).lower()
    return PRIORITY_LABELS.get(v, v.capitalize())


class Ticket(Base):
    __tablename__ = "tickets"

    id = Column(Integer, primary_key=True, index=True)
    # Human-friendly reference shown to staff and clients, e.g. "AXUS-1001".
    reference = Column(String, unique=True, index=True, nullable=True)
    # Graph conversationId, for threading inbound email replies onto the ticket.
    email_conversation_id = Column(String, index=True, nullable=True)
    title = Column(String, nullable=False)
    description = Column(Text)
    category = Column(String, nullable=True)  # e.g. Hardware, Software, Network, Email
    contact_address = Column(Text, nullable=True)   # customer-provided when opening via portal
    contact_phone = Column(String, nullable=True)   # customer-provided when opening via portal
    po_number = Column(String, nullable=True)        # customer PO#, optional, captured at portal open
    # Our invoice number for the work, recorded by staff (typically once the ticket is
    # closed/billed). Free text; shown as the "Invoice #" column on the Closed queue.
    invoice_number = Column(String, nullable=True)
    # Set when the reporter is a shared "multi-user" portal account: names the actual
    # person the work is being requested for (required at portal open for those users).
    work_requested_by = Column(String, nullable=True)
    scheduled_date = Column(DateTime, nullable=True)  # date+time (wall-clock ET), set when status == scheduled
    status = Column(Enum(TicketStatus), default=TicketStatus.open, nullable=False)
    priority = Column(Enum(TicketPriority), default=TicketPriority.medium, nullable=False)
    ticket_type = Column(Enum(TicketType), default=TicketType.standard, nullable=False)
    # Where the ticket came from (see TicketOrigin). Stored as a plain string so the
    # option set can evolve without a DB enum migration. Null for pre-existing rows.
    origin = Column(String, nullable=True)

    # Null only while the ticket is a Draft; assigning a business moves it to Open.
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=True)
    board_id = Column(Integer, ForeignKey("boards.id"), nullable=True)       # service board / queue
    contact_id = Column(Integer, ForeignKey("contacts.id"), nullable=True)   # legacy: email-intake reporter
    reporter_user_id = Column(Integer, ForeignKey("users.id"), nullable=True)  # business user who reported it
    # If set, this ticket belongs to a project (another ticket of type sow).
    project_id = Column(Integer, ForeignKey("tickets.id"), nullable=True)
    assigned_to_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_by_id = Column(Integer, ForeignKey("users.id"), nullable=False)

    total_hours = Column(Float, default=0.0)
    invoiced = Column(Boolean, default=False)
    invoice_id = Column(Integer, ForeignKey("invoices.id"), nullable=True)

    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), onupdate=func.now())
    closed_at = Column(DateTime(timezone=True), nullable=True)
    # Soft-delete / recycle bin: when set, the ticket is in the Archive and hidden
    # from every normal view. It is permanently purged manually or automatically
    # after the retention window (see app/archive_purge.py). Null = active.
    archived_at = Column(DateTime(timezone=True), nullable=True, index=True)

    client = relationship("Client", foreign_keys=[client_id])
    reporter = relationship("User", foreign_keys=[reporter_user_id])
    assigned_to = relationship("User", foreign_keys=[assigned_to_id])
    created_by = relationship("User", foreign_keys=[created_by_id])
    time_entries = relationship("TimeEntry", back_populates="ticket")
    comments = relationship(
        "TicketComment",
        back_populates="ticket",
        order_by="TicketComment.created_at",
        cascade="all, delete-orphan",
    )
    activities = relationship(
        "TicketActivity",
        back_populates="ticket",
        order_by="TicketActivity.created_at",
        cascade="all, delete-orphan",
    )
    attachments = relationship(
        "Attachment",
        back_populates="ticket",
        order_by="Attachment.created_at",
        cascade="all, delete-orphan",
    )


class TimeEntry(Base):
    __tablename__ = "time_entries"

    id = Column(Integer, primary_key=True, index=True)
    ticket_id = Column(Integer, ForeignKey("tickets.id"), nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    hours = Column(Float, nullable=False)
    notes = Column(Text)
    logged_at = Column(DateTime(timezone=True), server_default=func.now())
    # Set only when staff enter the time worked as a range (whole hours, ET):
    # logged_at is then the work START and work_end the work END.
    work_end = Column(DateTime(timezone=True), nullable=True)

    ticket = relationship("Ticket", back_populates="time_entries")
    user = relationship("User", foreign_keys=[user_id])


class TicketComment(Base):
    __tablename__ = "ticket_comments"

    id = Column(Integer, primary_key=True, index=True)
    ticket_id = Column(Integer, ForeignKey("tickets.id"), nullable=False)
    author_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    body = Column(Text, nullable=False)
    # Internal notes are staff-only; public replies are visible to the client.
    is_internal = Column(Boolean, default=False, nullable=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    ticket = relationship("Ticket", back_populates="comments")
    author = relationship("User", foreign_keys=[author_id])


class TicketActivity(Base):
    __tablename__ = "ticket_activities"

    id = Column(Integer, primary_key=True, index=True)
    ticket_id = Column(Integer, ForeignKey("tickets.id"), nullable=False)
    # Who performed the action; null for system-generated events.
    user_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    action = Column(String, nullable=False)   # e.g. created, status_changed, assigned
    detail = Column(String, nullable=True)    # human-readable description of the change
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    ticket = relationship("Ticket", back_populates="activities")
    user = relationship("User", foreign_keys=[user_id])
