from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, BackgroundTasks
from fastapi.responses import FileResponse
from sqlalchemy import func
from sqlalchemy.orm import Session
from typing import List, Optional
from datetime import datetime, timezone, date, timedelta
from zoneinfo import ZoneInfo
from uuid import uuid4
import os
import random
import re
from app.database import get_db
from app.models.ticket import (
    Ticket, TimeEntry, TicketComment, TicketActivity, TicketStatus, TicketType,
    TICKET_ORIGINS, priority_label, status_label,
)
from app.models.ticket_watcher import TicketWatcher
from app.models.attachment import Attachment
from app.auth import get_current_user, require_staff, require_admin
from app.models.user import User, UserRole
from pydantic import BaseModel

router = APIRouter(prefix="/api/tickets", tags=["tickets"])

STANDARD_HOUR_LIMIT = 8.0
_ET = ZoneInfo("America/New_York")   # time-entry ranges are entered in Eastern


def _hr(h: float) -> str:
    """Hour 0-24 in 15-minute steps -> '12 AM', '1:15 PM', ... (24 = midnight)."""
    h %= 24
    hh, mm = int(h), int(round((h - int(h)) * 60))
    return f"{hh % 12 or 12}:{mm:02d} {'AM' if hh < 12 else 'PM'}"


DRAFT_NEEDS_BUSINESS = "This ticket is a Draft. Assign a business to it first."


def _validate_origin(origin: Optional[str]) -> None:
    if origin is not None and origin not in TICKET_ORIGINS:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid origin '{origin}'. Allowed: {', '.join(TICKET_ORIGINS)}",
        )


def _default_origin(user: User) -> str:
    """A ticket with no explicit origin is attributed by who created it: a client
    logging in is coming through the portal; staff are opening it themselves."""
    role = user.role.value if hasattr(user.role, "value") else user.role
    return "client_portal" if role == "client" else "axus_tech"


def _unique_ticket_number(db: Session) -> int:
    """A 7-digit number unique across *all* references (any prefix), so the number
    can be re-prefixed when a ticket changes role (T- ticket, C- child, P- project)."""
    for _ in range(50):
        n = random.randint(1000000, 9999999)
        if not db.query(Ticket).filter(Ticket.reference.like(f"%-{n}")).first():
            return n
    raise HTTPException(status_code=500, detail="Could not allocate a ticket reference")


def generate_ticket_reference(db: Session, prefix: str = "T") -> str:
    """A new ticket reference, e.g. 'T-481923' (standalone) or 'C-481923' (under a project)."""
    return f"{prefix}-{_unique_ticket_number(db)}"


def _renumber(reference: str, prefix: str) -> str:
    """Swap a reference's prefix, keeping its number: ('A-123456','C') -> 'C-123456'."""
    if reference and "-" in reference:
        return f"{prefix}-{reference.split('-')[-1]}"
    return reference


def _validate_project_parent(db: Session, project_id: Optional[int], self_id: Optional[int] = None):
    """A ticket may be linked only to a real project (a ticket of type sow), not itself."""
    if project_id is None:
        return
    if self_id is not None and project_id == self_id:
        raise HTTPException(status_code=400, detail="A ticket cannot be its own project")
    parent = db.query(Ticket).filter(Ticket.id == project_id).first()
    if not parent:
        raise HTTPException(status_code=404, detail="Project not found")
    if parent.ticket_type != TicketType.sow:
        raise HTTPException(status_code=400, detail="That ticket is not a project")

# Where uploaded files are stored on disk, and the per-file size cap.
UPLOAD_DIR = os.getenv("UPLOAD_DIR", "uploads")
MAX_ATTACHMENT_BYTES = int(os.getenv("MAX_ATTACHMENT_MB", "25")) * 1024 * 1024
os.makedirs(UPLOAD_DIR, exist_ok=True)


class TicketIn(BaseModel):
    title: str
    description: Optional[str] = None
    category: Optional[str] = None
    priority: str = "medium"
    client_id: int
    board_id: Optional[int] = None
    reporter_user_id: Optional[int] = None  # business user who reported it
    assigned_to_id: Optional[int] = None
    project_id: Optional[int] = None        # parent project (a ticket of type sow)
    origin: Optional[str] = None            # where it came from; defaults by creator role
    contact_address: Optional[str] = None   # optional customer contact info
    contact_phone: Optional[str] = None
    po_number: Optional[str] = None
    invoice_number: Optional[str] = None     # our invoice #, recorded by staff
    work_requested_by: Optional[str] = None  # who the work is for (multi-user accounts)
    scheduled_date: Optional[datetime] = None


class TicketUpdate(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    category: Optional[str] = None
    status: Optional[str] = None
    priority: Optional[str] = None
    client_id: Optional[int] = None
    board_id: Optional[int] = None
    reporter_user_id: Optional[int] = None
    assigned_to_id: Optional[int] = None
    project_id: Optional[int] = None
    origin: Optional[str] = None
    contact_address: Optional[str] = None
    contact_phone: Optional[str] = None
    po_number: Optional[str] = None
    invoice_number: Optional[str] = None
    work_requested_by: Optional[str] = None
    scheduled_date: Optional[datetime] = None


class TimeEntryIn(BaseModel):
    hours: Optional[float] = None
    notes: Optional[str] = None
    # Optional "when the work happened": a date plus a whole-hour range in US
    # Eastern (start 0-23, end 1-24, e.g. 13 -> 14 = 1-2 PM). When given, hours
    # is derived from the range; when omitted the entry is stamped "now".
    work_date: Optional[date] = None
    start_hour: Optional[float] = None   # 15-minute steps, e.g. 13.25 = 1:15 PM
    end_hour: Optional[float] = None


class TimeEntryOut(BaseModel):
    id: int
    hours: float
    notes: Optional[str]
    logged_at: datetime
    work_end: Optional[datetime] = None
    user_id: int

    class Config:
        from_attributes = True


class CommentIn(BaseModel):
    body: Optional[str] = None
    is_internal: bool = False  # internal note (staff-only) vs public reply to the client
    close: bool = False        # also close the case (close-on-reply)


class CommentOut(BaseModel):
    id: int
    ticket_id: int
    author_id: int
    body: str
    is_internal: bool
    created_at: datetime

    class Config:
        from_attributes = True


class ActivityOut(BaseModel):
    id: int
    ticket_id: int
    user_id: Optional[int]
    action: str
    detail: Optional[str]
    created_at: datetime

    class Config:
        from_attributes = True


class AttachmentOut(BaseModel):
    id: int
    ticket_id: int
    comment_id: Optional[int]
    uploaded_by_id: int
    filename: str
    content_type: Optional[str]
    size: int
    created_at: datetime

    class Config:
        from_attributes = True


def _log_activity(db: Session, ticket_id: int, user_id: Optional[int], action: str, detail: Optional[str] = None):
    """Record a ticket lifecycle event. Caller is responsible for committing."""
    db.add(TicketActivity(ticket_id=ticket_id, user_id=user_id, action=action, detail=detail))


def _fmt(value):
    """Render a value for an activity message, unwrapping enums to their value."""
    return value.value if hasattr(value, "value") else value


def _fmt_field(db, field, value):
    """Render an audited field value for activity, resolving user-id fields to names."""
    if field in ("assigned_to_id", "reporter_user_id"):
        if not value:
            return "Unassigned" if field == "assigned_to_id" else "None"
        u = db.query(User).filter(User.id == value).first()
        return (u.full_name or u.email) if u else f"#{value}"
    if field == "priority":
        return priority_label(value)
    return _fmt(value)


def _fmt_sched(dt):
    """Human-friendly scheduled date for client emails/activity. Includes the time
    of day when one was set; a date-only schedule is stored at midnight and shows
    the date alone."""
    if dt is None:
        return ""
    try:
        if dt.hour or dt.minute:
            return dt.strftime("%A, %B %-d, %Y at %-I:%M %p")
        return dt.strftime("%A, %B %-d, %Y")
    except (ValueError, AttributeError, TypeError):
        return str(dt)


# Fields whose changes are recorded in the ticket activity log, with display labels.
AUDITED_FIELDS = {
    "status": "Status",
    "priority": "Priority",
    "assigned_to_id": "Assignee",
    "category": "Category",
    "origin": "Origin",
}


class TicketOut(BaseModel):
    id: int
    reference: Optional[str]
    title: str
    description: Optional[str]
    category: Optional[str]
    status: str
    priority: str
    ticket_type: str
    origin: Optional[str] = None
    client_id: Optional[int] = None   # none while the ticket is a Draft
    board_id: Optional[int]
    contact_id: Optional[int]
    reporter_user_id: Optional[int]
    assigned_to_id: Optional[int]
    project_id: Optional[int]
    created_by_id: int
    total_hours: float
    invoiced: bool
    created_at: datetime
    updated_at: Optional[datetime]
    closed_at: Optional[datetime]
    archived_at: Optional[datetime] = None   # set while in the Archive (recycle bin)
    # Provenance. Native tickets are "native"; rows mirrored from the legacy
    # Xcitium Service Desk are "xcitium" (read-only). For xcitium rows the client
    # and reporter come as names (no native FK), so the UI shows them inline.
    source: str = "native"
    client_name: Optional[str] = None
    reporter_name: Optional[str] = None
    # Customer-provided contact info captured at portal open (shown in staff Properties).
    contact_address: Optional[str] = None
    contact_phone: Optional[str] = None
    po_number: Optional[str] = None
    invoice_number: Optional[str] = None
    work_requested_by: Optional[str] = None
    scheduled_date: Optional[datetime] = None

    class Config:
        from_attributes = True


# Map the legacy Xcitium status/priority vocabulary onto the native one so the
# existing queue filters and badges keep working for imported rows.
_XCITIUM_STATUS = {"open": "open", "closed": "closed", "resolved": "closed",
                   "waiting": "waiting", "in_progress": "in_progress",
                   "assigned": "in_progress", "reopened": "open"}
_XCITIUM_PRIORITY = {"low": "low", "normal": "medium", "medium": "medium",
                     "high": "high", "critical": "critical", "emergency": "critical"}


def _xcitium_row(xt, board_id=None) -> TicketOut:
    """Shape one mirrored Xcitium ticket as a read-only TicketOut. The id is the
    negative external id so it never collides with a native ticket id and the UI
    can route it to the read-only detail endpoint. `board_id` places the row on the
    Support board so imported cases appear there alongside native tickets."""
    return TicketOut(
        id=-xt.external_id,
        # Prefer the real Xcitium ticket number (from the CSV export) when known.
        reference=f"X-{xt.display_number or xt.external_id}",
        title=xt.subject or "(no subject)",
        description=None,
        category=xt.category,
        status=_XCITIUM_STATUS.get((xt.status or "").lower(), "open"),
        priority=_XCITIUM_PRIORITY.get((xt.priority or "").lower(), "medium"),
        ticket_type="standard",
        origin=None,   # unknown for legacy mirrored rows
        client_id=0, board_id=board_id, contact_id=None, reporter_user_id=None,
        assigned_to_id=None, project_id=None, created_by_id=0,
        total_hours=0.0, invoiced=False,
        created_at=xt.create_date or xt.synced_at,
        updated_at=xt.update_date, closed_at=None,
        source="xcitium",
        client_name=xt.organization_name,
        reporter_name=xt.username,
    )


@router.get("/", response_model=List[TicketOut])
def list_tickets(
    status: Optional[str] = None,
    client_id: Optional[int] = None,
    include_xcitium: bool = True,
    archived: bool = False,
    db: Session = Depends(get_db),
    _=Depends(get_current_user)
):
    q = db.query(Ticket)
    if status:
        q = q.filter(Ticket.status == status)
    if client_id:
        q = q.filter(Ticket.client_id == client_id)
    if archived:
        # The Archive (recycle bin): only soft-deleted native tickets, newest-archived
        # first. Xcitium mirror rows can't be archived, so they're never included here.
        q = q.filter(Ticket.archived_at.isnot(None))
        return [TicketOut.model_validate(t) for t in q.order_by(Ticket.archived_at.desc()).all()]
    # Normal views never show archived tickets.
    q = q.filter(Ticket.archived_at.is_(None))
    rows = [TicketOut.model_validate(t) for t in q.order_by(Ticket.created_at.desc()).all()]

    # Merge in the read-only Xcitium mirror (skipped when filtering by a native
    # client, since imported rows have no native client_id).
    if include_xcitium and not client_id:
        from app.models.xcitium import XcitiumTicket
        from app.models.board import default_board_id
        support_board = default_board_id(db)   # imported cases live on the Support board
        xq = db.query(XcitiumTicket)
        xrows = [_xcitium_row(x, support_board) for x in xq.all()]
        if status:
            xrows = [r for r in xrows if r.status == status]
        rows.extend(xrows)

        def _epoch(r):
            dt = r.created_at
            if dt is None:
                return 0.0
            try:
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return dt.timestamp()
            except (OverflowError, OSError, ValueError):
                return 0.0

        rows.sort(key=_epoch, reverse=True)
    return rows


@router.post("/", response_model=TicketOut)
def create_ticket(data: TicketIn, background: BackgroundTasks, db: Session = Depends(get_db),
                  current_user: User = Depends(get_current_user)):
    from app.models.board import default_board_id
    from app import notify
    _validate_project_parent(db, data.project_id)
    _validate_origin(data.origin)
    payload = data.model_dump()
    payload["origin"] = data.origin or _default_origin(current_user)
    ticket = Ticket(
        **payload,
        created_by_id=current_user.id,
        ticket_type=TicketType.standard,
    )
    if ticket.board_id is None:
        ticket.board_id = default_board_id(db)
    db.add(ticket)
    # a ticket created under a project gets a child reference (C-), otherwise a ticket one (T-)
    ticket.reference = generate_ticket_reference(db, prefix="C" if data.project_id else "T")
    db.flush()  # assign ticket.id for the activity log
    _log_activity(db, ticket.id, current_user.id, "created", f"Ticket created: {ticket.title}")
    db.commit()
    db.refresh(ticket)
    # Email staff: the assignee if pre-assigned, else the whole team (never the creator).
    background.add_task(notify.notify_new_ticket, ticket.id, current_user.id)
    background.add_task(notify.notify_ticket_received, ticket.id)  # client ack (if reporter is a client)
    return ticket


@router.get("/{ticket_id}", response_model=TicketOut)
def get_ticket(ticket_id: int, db: Session = Depends(get_db), _=Depends(get_current_user)):
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    return ticket


# "From:" line of a forwarded email kept in the description.
_FROM_RE = re.compile(r"^[ \t>*]*From:.*?([\w.+'-]+@[\w-]+(?:\.[\w-]+)+)", re.I | re.M)


def _case_opened_pending(db: Session, ticket: Ticket) -> bool:
    """True while a ticket that is (or was) a Draft still owes its client the one-time
    'case opened' email, which goes out when it first gets a client contact."""
    if ticket.status == TicketStatus.draft:
        return True
    acts = db.query(TicketActivity).filter(TicketActivity.ticket_id == ticket.id)
    return (ticket.status != TicketStatus.closed
            and acts.filter(TicketActivity.detail.like("Status changed from draft to %")).first() is not None
            and acts.filter(TicketActivity.action == "case_opened_sent").first() is None)


@router.get("/{ticket_id}/contact-suggestion")
def contact_suggestion(ticket_id: int, db: Session = Depends(get_db), _=Depends(require_staff)):
    """Who the forwarded email came from, when that address is a known client user.
    Only a suggestion: nothing is assigned or sent until staff confirm it."""
    from app.models.client import Client
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    if ticket.reporter_user_id or not _case_opened_pending(db, ticket):
        return {"pending": False, "suggestion": None}
    # First sender outside Axus: a chain may start with one of us forwarding it.
    sender = next((a for a in _FROM_RE.findall(ticket.description or "")
                   if not a.lower().endswith("@axustechnologies.com")), None)
    row = None
    if sender:
        row = (db.query(User, Client).join(Client, Client.id == User.client_id)
               .filter(func.lower(User.email) == sender.lower(), User.role == UserRole.client,
                       User.is_active.is_(True), Client.is_active.is_(True),
                       Client.company_name != "Dummy Business").first())
    if row and ticket.client_id and row[1].id != ticket.client_id:
        row = None   # already filed under another business
    return {"pending": True, "suggestion": None if not row else {
        "user_id": row[0].id, "full_name": row[0].full_name, "email": row[0].email,
        "client_id": row[1].id, "company_name": row[1].company_name}}


@router.get("/{ticket_id}/children", response_model=List[TicketOut])
def list_project_tickets(ticket_id: int, db: Session = Depends(get_db), _=Depends(get_current_user)):
    """Tickets associated with this project (its children)."""
    return (
        db.query(Ticket)
        .filter(Ticket.project_id == ticket_id)
        .order_by(Ticket.created_at.desc())
        .all()
    )


class ProjectAttachmentOut(BaseModel):
    id: int
    ticket_id: int
    ticket_reference: Optional[str]
    filename: str
    size: int
    created_at: datetime


@router.get("/{ticket_id}/project-attachments", response_model=List[ProjectAttachmentOut])
def list_project_attachments(ticket_id: int, db: Session = Depends(get_db), _=Depends(get_current_user)):
    """Every file uploaded to a project — on the project itself or on any ticket inside it."""
    child_ids = [r[0] for r in db.query(Ticket.id).filter(Ticket.project_id == ticket_id).all()]
    ticket_ids = [ticket_id] + child_ids
    refmap = {tid: ref for tid, ref in
              db.query(Ticket.id, Ticket.reference).filter(Ticket.id.in_(ticket_ids)).all()}
    atts = (
        db.query(Attachment)
        .filter(Attachment.ticket_id.in_(ticket_ids))
        .order_by(Attachment.created_at.desc())
        .all()
    )
    return [
        ProjectAttachmentOut(
            id=a.id, ticket_id=a.ticket_id, ticket_reference=refmap.get(a.ticket_id),
            filename=a.filename, size=a.size, created_at=a.created_at,
        )
        for a in atts
    ]


@router.put("/{ticket_id}", response_model=TicketOut)
def update_ticket(ticket_id: int, data: TicketUpdate, background: BackgroundTasks,
                  db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    from app import notify
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    _validate_project_parent(db, data.project_id, self_id=ticket_id)
    _validate_origin(data.origin)

    changes = data.model_dump(exclude_none=True)
    # A reporter_user_id of 0 is the explicit "clear the contact" signal (e.g. when a
    # ticket is moved to a different business), since exclude_none drops a real null.
    if changes.get("reporter_user_id") == 0:
        changes["reporter_user_id"] = None
    # Snapshot audited fields before applying, so we can log what actually changed.
    old = {field: getattr(ticket, field) for field in AUDITED_FIELDS if field in changes}
    old_status = str(getattr(ticket.status, "value", ticket.status))
    old_scheduled = ticket.scheduled_date

    # A ticket may only be moved to (or kept in) Scheduled with a scheduled date.
    # Enforce it server-side so no path — UI or API — can land in Scheduled without one.
    # A Draft has no business yet. Assigning one opens it; until then no other status is
    # allowed, and a ticket that has a business can't go back to Draft.
    result_client = changes.get("client_id") or ticket.client_id
    if not changes.get("client_id"):
        changes.pop("client_id", None)
    opened_draft = old_status == "draft" and bool(result_client)
    if opened_draft and changes.get("status", "draft") == "draft":
        changes["status"] = TicketStatus.open
        old["status"] = ticket.status
    result_status = _fmt(changes.get("status", old_status))
    if result_status != "draft" and not result_client:
        raise HTTPException(status_code=400, detail=DRAFT_NEEDS_BUSINESS)
    if result_status == "draft" and result_client:
        raise HTTPException(status_code=400, detail="A ticket that has a business can't be a Draft.")
    if result_status == "scheduled" and not changes.get("scheduled_date", ticket.scheduled_date):
        raise HTTPException(
            status_code=400,
            detail="A scheduled date is required before a ticket can be set to Scheduled.",
        )

    # A ticket must be assigned to a user before it can be closed. The assignee may be
    # set in this same request, so check the resulting value, not just the stored one.
    result_assignee = changes.get("assigned_to_id", ticket.assigned_to_id)
    if result_status == "closed" and old_status != "closed" and not result_assignee:
        raise HTTPException(
            status_code=400,
            detail="A ticket must be assigned to a user before it can be closed.",
        )

    # A former Draft tells its client "case opened" once, when it first gets a contact.
    send_opened = False
    if changes.get("reporter_user_id") and not ticket.reporter_user_id and result_status not in ("draft", "closed"):
        contact = db.query(User).filter(User.id == changes["reporter_user_id"]).first()
        send_opened = bool(contact and contact.role == UserRole.client and contact.client_id == result_client
                           and _case_opened_pending(db, ticket))

    for key, value in changes.items():
        setattr(ticket, key, value)

    # Joining a project re-prefixes the reference to a child one (C-), keeping the number.
    if changes.get("project_id") and ticket.ticket_type != TicketType.sow and not (ticket.reference or "").startswith("C-"):
        old_ref = ticket.reference
        ticket.reference = _renumber(ticket.reference, "C")
        _log_activity(db, ticket.id, current_user.id, "linked_to_project",
                      f"Linked to project ({old_ref} → {ticket.reference})")

    # Auto-close timestamp
    if data.status == TicketStatus.closed and not ticket.closed_at:
        ticket.closed_at = datetime.utcnow()

    # A scheduled date only applies while the ticket is Scheduled.
    if str(getattr(ticket.status, "value", ticket.status)) != "scheduled":
        ticket.scheduled_date = None

    for field, label in AUDITED_FIELDS.items():
        if field in changes and changes[field] != old[field]:
            _log_activity(
                db, ticket.id, current_user.id, f"{field}_changed",
                f"{label} changed from {_fmt_field(db, field, old[field])} to {_fmt_field(db, field, changes[field])}",
            )

    if send_opened:
        _log_activity(db, ticket.id, current_user.id, "case_opened_sent",
                      f"Case opened email sent to {contact.full_name or contact.email}")
    db.commit()
    db.refresh(ticket)
    if send_opened:
        background.add_task(notify.notify_ticket_received, ticket.id)
    # Notify the newly-assigned staff member (not if you assigned it to yourself).
    if "assigned_to_id" in changes and changes["assigned_to_id"] and \
            changes["assigned_to_id"] != old.get("assigned_to_id"):
        background.add_task(notify.notify_assignment, ticket.id,
                            changes["assigned_to_id"], current_user.id)
    # Notify everyone on the ticket (participants + staff) of meaningful updates.
    _NOTIFY_UPDATE_FIELDS = {"status": "Status", "priority": "Priority", "category": "Category"}
    status_closed = ("status" in changes and changes["status"] == TicketStatus.closed
                     and old.get("status") != TicketStatus.closed)
    if status_closed:
        # Closing a case: send the combined "case closed" email to participants —
        # including the client (reporter) — and to the intake inbox (info@).
        background.add_task(notify.notify_participants_closed, ticket.id, "",
                            current_user.id, current_user.full_name)
    else:
        summary = []
        for f, label in _NOTIFY_UPDATE_FIELDS.items():
            if f in changes and changes[f] != old.get(f):
                if f == "status" and str(_fmt(changes[f])) == "scheduled":
                    continue  # announced below, together with the scheduled date+time
                if f == "status" and opened_draft and str(_fmt(changes[f])) == "open":
                    continue  # filing a draft under its business isn't an update to announce
                val = status_label(changes[f]) if f == "status" else _fmt(changes[f])
                summary.append(f"{label} changed to {val}.")
        # When the ticket is Scheduled, tell the client the date+time — both when it's
        # first scheduled and when an existing schedule is moved to a new time.
        now_status = str(getattr(ticket.status, "value", ticket.status))
        if now_status == "scheduled" and ticket.scheduled_date is not None:
            when = _fmt_sched(ticket.scheduled_date)
            if "status" in changes and old_status != "scheduled":
                summary.append(f"This ticket has been scheduled for {when}.")
            elif ticket.scheduled_date != old_scheduled:
                summary.append(f"This ticket has been rescheduled for {when}.")
        # The "case opened" email already covers a change saved together with the contact.
        if summary and not (send_opened and now_status != "scheduled"):
            background.add_task(notify.notify_participants_update, ticket.id,
                                " ".join(summary), current_user.id, current_user.full_name)
    return ticket


@router.post("/{ticket_id}/convert-to-project", response_model=TicketOut)
def convert_to_project(ticket_id: int, db: Session = Depends(get_db),
                       current_user: User = Depends(require_staff)):
    """Admin/technician: turn a ticket into a Project — mark it SOW, move it to the
    Projects board, and assign it (to the converter if it's currently unassigned)."""
    from app.models.board import project_board_id
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    if ticket.ticket_type == TicketType.sow:
        raise HTTPException(status_code=400, detail="Ticket is already a Project")
    if ticket.status == TicketStatus.draft:
        raise HTTPException(status_code=400, detail=DRAFT_NEEDS_BUSINESS)

    ticket.ticket_type = TicketType.sow
    pb = project_board_id(db)
    if pb:
        ticket.board_id = pb
    if not ticket.assigned_to_id:
        ticket.assigned_to_id = current_user.id

    # Re-prefix the reference as a project: keep the same number, swap to 'P-'.
    old_ref = ticket.reference
    ticket.reference = _renumber(ticket.reference, "P")

    detail = f"Converted to Project ({old_ref} → {ticket.reference})" if old_ref else "Converted to Project"
    _log_activity(db, ticket.id, current_user.id, "converted_to_project", detail)
    db.commit()
    db.refresh(ticket)
    return ticket


def _work_range(work_date, s, e):
    """Validate an Eastern work range in 15-minute steps -> (hours, start_utc, end_utc, label)."""
    if (s is None or e is None or not (0 <= s < 24 and 0 < e <= 24 and e > s)
            or (s * 4) % 1 or (e * 4) % 1):
        raise HTTPException(status_code=400, detail="Enter a valid time range in 15-minute steps (end after start).")
    day0 = datetime.combine(work_date, datetime.min.time(), tzinfo=_ET)
    start, end = day0 + timedelta(hours=s), day0 + timedelta(hours=e)
    label = f" ({work_date.strftime('%b')} {work_date.day}, {_hr(s)}-{_hr(e)})"
    return float(e - s), start.astimezone(timezone.utc), end.astimezone(timezone.utc), label


def _valid_hours(h):
    if not h or h <= 0:
        raise HTTPException(status_code=400, detail="Hours must be greater than 0.")
    return float(h)


def _fmt_h(h):
    return h if h % 1 else int(h)


@router.post("/{ticket_id}/time", response_model=TimeEntryOut)
def log_time(
    ticket_id: int,
    data: TimeEntryIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")

    entry = TimeEntry(ticket_id=ticket_id, user_id=current_user.id, notes=data.notes)
    when = ""
    if data.work_date is not None:
        entry.hours, entry.logged_at, entry.work_end, when = _work_range(data.work_date, data.start_hour, data.end_hour)
    else:
        entry.hours = _valid_hours(data.hours)
    db.add(entry)
    hrs = entry.hours if entry.hours % 1 else int(entry.hours)

    # Update total hours and auto-promote to SOW if over 8 hours
    ticket.total_hours = (ticket.total_hours or 0) + entry.hours
    _log_activity(db, ticket_id, current_user.id, "time_logged", f"Logged {hrs}h{when}")
    if ticket.total_hours >= STANDARD_HOUR_LIMIT and ticket.ticket_type == TicketType.standard:
        ticket.ticket_type = TicketType.sow
        _log_activity(db, ticket_id, None, "type_changed", "Promoted to SOW (over 8 hours)")

    db.commit()
    db.refresh(entry)
    return entry


@router.get("/{ticket_id}/time", response_model=List[TimeEntryOut])
def get_time_entries(ticket_id: int, db: Session = Depends(get_db), _=Depends(get_current_user)):
    return db.query(TimeEntry).filter(TimeEntry.ticket_id == ticket_id).all()


@router.put("/{ticket_id}/time/{entry_id}", response_model=TimeEntryOut)
def edit_time_entry(ticket_id: int, entry_id: int, data: TimeEntryIn,
                    db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Edit a time entry (author or admin). Fields sent are changed:
    notes; work_date+start_hour+end_hour (sets a time range); or hours alone
    (plain duration, clears any range). Ticket total hours follow the change."""
    entry = db.query(TimeEntry).filter(TimeEntry.id == entry_id, TimeEntry.ticket_id == ticket_id).first()
    if not entry:
        raise HTTPException(status_code=404, detail="Time entry not found")
    if entry.user_id != current_user.id and current_user.role != "admin":
        raise HTTPException(status_code=403, detail="You can only edit your own time entries")
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    sent = data.model_fields_set
    changes = []
    old_hours = entry.hours or 0
    if data.work_date is not None:
        entry.hours, entry.logged_at, entry.work_end, when = _work_range(data.work_date, data.start_hour, data.end_hour)
        changes.append(f"time{when}")
    elif "hours" in sent:
        entry.hours = _valid_hours(data.hours)
        entry.work_end = None
    if entry.hours != old_hours:
        changes.append(f"{_fmt_h(old_hours)}h -> {_fmt_h(entry.hours)}h")
        ticket.total_hours = max(0.0, (ticket.total_hours or 0) - old_hours + entry.hours)
        if ticket.total_hours >= STANDARD_HOUR_LIMIT and ticket.ticket_type == TicketType.standard:
            ticket.ticket_type = TicketType.sow
            _log_activity(db, ticket_id, None, "type_changed", "Promoted to SOW (over 8 hours)")
    if "notes" in sent:
        new_notes = (data.notes or "").strip() or None
        if new_notes != entry.notes:
            entry.notes = new_notes
            changes.append("notes")
    if changes:
        _log_activity(db, ticket_id, current_user.id, "time_edited", "Time entry updated: " + ", ".join(changes))
    db.commit()
    db.refresh(entry)
    return entry


@router.post("/{ticket_id}/comments")
def add_comment(
    ticket_id: int,
    data: CommentIn,
    background: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")

    body = (data.body or "").strip()
    # Posting a reply/note requires a message; closing the case (checkbox only) does not.
    if not body and not data.close:
        raise HTTPException(status_code=400, detail="Please enter your message before posting.")

    comment = None
    if body:
        comment = TicketComment(
            ticket_id=ticket_id,
            author_id=current_user.id,
            body=data.body,
            is_internal=data.is_internal,
        )
        db.add(comment)
        _log_activity(
            db, ticket_id, current_user.id, "comment_added",
            "Internal note added" if data.is_internal else "Public reply added",
        )

    closed = False
    if data.close and ticket.status != TicketStatus.closed:
        if ticket.status == TicketStatus.draft:
            raise HTTPException(status_code=400, detail=DRAFT_NEEDS_BUSINESS)
        # A ticket must be assigned to a user before it can be closed.
        if not ticket.assigned_to_id:
            raise HTTPException(
                status_code=400,
                detail="A ticket must be assigned to a user before it can be closed.",
            )
        ticket.status = TicketStatus.closed
        if not ticket.closed_at:
            ticket.closed_at = datetime.utcnow()
        _log_activity(db, ticket_id, current_user.id, "status_changed", "Closed by staff on reply")
        closed = True

    # A child comment doesn't trigger Ticket.onupdate — bump updated_at so the queue
    # "Updated" time reflects the latest activity. Skip internal-only notes so the
    # client-visible "Updated" time isn't moved by activity clients can't see.
    if (comment and not data.is_internal) or closed:
        ticket.updated_at = datetime.now(timezone.utc)

    db.commit()
    if comment:
        db.refresh(comment)

    from app import notify
    # A public reply's text rides along; an internal note is never emailed to the client.
    public_body = body if (comment and not data.is_internal) else ""
    if closed:
        # One combined email: final public reply (if any) + close notice, staff -> info@.
        background.add_task(notify.notify_participants_closed, ticket_id, public_body,
                            current_user.id, current_user.full_name)
    elif comment and not data.is_internal:
        background.add_task(notify.notify_participants_reply, ticket_id, data.body,
                            current_user.id, current_user.full_name)

    if comment:
        return CommentOut.model_validate(comment)
    return {"ok": True, "closed": closed}


@router.get("/{ticket_id}/comments", response_model=List[CommentOut])
def get_comments(
    ticket_id: int,
    public_only: bool = False,
    db: Session = Depends(get_db),
    _=Depends(get_current_user),
):
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")

    q = db.query(TicketComment).filter(TicketComment.ticket_id == ticket_id)
    # public_only hides internal staff notes (e.g. for the future client portal).
    if public_only:
        q = q.filter(TicketComment.is_internal == False)  # noqa: E712
    return q.order_by(TicketComment.created_at).all()


class CommentEditIn(BaseModel):
    body: str


def _editable_comment(db, ticket_id, comment_id, user):
    c = db.query(TicketComment).filter(
        TicketComment.id == comment_id, TicketComment.ticket_id == ticket_id).first()
    if not c:
        raise HTTPException(status_code=404, detail="Comment not found")
    # Authors may edit/delete their own notes; admins may manage any.
    if c.author_id != user.id and user.role != "admin":
        raise HTTPException(status_code=403, detail="You can only edit your own notes")
    return c


@router.put("/{ticket_id}/comments/{comment_id}", response_model=CommentOut)
def edit_comment(ticket_id: int, comment_id: int, data: CommentEditIn,
                 db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    comment = _editable_comment(db, ticket_id, comment_id, current_user)
    comment.body = data.body
    _log_activity(db, ticket_id, current_user.id, "comment_edited", "Note edited")
    db.commit()
    db.refresh(comment)
    return comment


@router.delete("/{ticket_id}/comments/{comment_id}")
def delete_comment(ticket_id: int, comment_id: int,
                   db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    comment = _editable_comment(db, ticket_id, comment_id, current_user)
    db.delete(comment)
    _log_activity(db, ticket_id, current_user.id, "comment_deleted", "Note deleted")
    db.commit()
    return {"status": "deleted", "id": comment_id}


# ----- Ticket users (additional users beyond the reporter) -----
MAX_ADDITIONAL_USERS = 10


class WatcherIn(BaseModel):
    user_id: Optional[int] = None   # an existing user
    email: Optional[str] = None     # or add anyone by email
    name: Optional[str] = None      # optional display name for a new email participant


class WatcherOut(BaseModel):
    id: int
    full_name: str
    email: str

    class Config:
        from_attributes = True


def _watcher_users(db: Session, ticket_id: int):
    """The User rows currently attached to a ticket as additional users."""
    return (
        db.query(User)
        .join(TicketWatcher, TicketWatcher.user_id == User.id)
        .filter(TicketWatcher.ticket_id == ticket_id)
        .order_by(User.full_name)
        .all()
    )


@router.get("/{ticket_id}/watchers", response_model=List[WatcherOut])
def list_watchers(ticket_id: int, db: Session = Depends(get_db), _=Depends(get_current_user)):
    return _watcher_users(db, ticket_id)


@router.post("/{ticket_id}/watchers", response_model=WatcherOut)
def add_watcher(ticket_id: int, data: WatcherIn, background: BackgroundTasks,
                db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    if data.user_id:
        user = db.query(User).filter(User.id == data.user_id).first()
        if not user:
            raise HTTPException(status_code=404, detail="User not found")
    elif data.email:
        em = (data.email or "").strip().lower()
        if "@" not in em or "." not in em.rsplit("@", 1)[-1]:
            raise HTTPException(status_code=400, detail="Enter a valid email address.")
        user = db.query(User).filter(User.email.ilike(em)).first()
        if not user and ticket.status == TicketStatus.draft:
            raise HTTPException(status_code=400, detail=DRAFT_NEEDS_BUSINESS)
        if not user:
            user = User(email=em, full_name=(data.name or "").strip() or em.split("@")[0],
                        hashed_password="", role=UserRole.client, client_id=ticket.client_id)
            db.add(user)
            db.flush()
    else:
        raise HTTPException(status_code=400, detail="Choose a user or enter an email address.")
    # Drafts are staff-only: no client is added (or emailed) before a business is assigned.
    if ticket.status == TicketStatus.draft and user.role == UserRole.client:
        raise HTTPException(status_code=400, detail=DRAFT_NEEDS_BUSINESS)
    if user.id == ticket.reporter_user_id:
        raise HTTPException(status_code=400, detail="That user already opened this ticket")
    existing = db.query(TicketWatcher).filter(
        TicketWatcher.ticket_id == ticket_id, TicketWatcher.user_id == user.id).first()
    if existing:
        raise HTTPException(status_code=400, detail="User is already on this ticket")
    if db.query(TicketWatcher).filter(TicketWatcher.ticket_id == ticket_id).count() >= MAX_ADDITIONAL_USERS:
        raise HTTPException(status_code=400, detail=f"A ticket can have at most {MAX_ADDITIONAL_USERS} additional users")
    db.add(TicketWatcher(ticket_id=ticket_id, user_id=user.id))
    _log_activity(db, ticket_id, current_user.id, "user_added", f"Added {user.full_name} to the ticket")
    db.commit()
    from app import notify
    background.add_task(notify.notify_participant_added, ticket_id, user.id, current_user.id)
    return user


@router.delete("/{ticket_id}/watchers/{user_id}")
def remove_watcher(ticket_id: int, user_id: int, db: Session = Depends(get_db),
                   current_user: User = Depends(get_current_user)):
    w = db.query(TicketWatcher).filter(
        TicketWatcher.ticket_id == ticket_id, TicketWatcher.user_id == user_id).first()
    if not w:
        raise HTTPException(status_code=404, detail="User is not on this ticket")
    user = db.query(User).filter(User.id == user_id).first()
    db.delete(w)
    _log_activity(db, ticket_id, current_user.id, "user_removed",
                  f"Removed {user.full_name if user else 'user'} from the ticket")
    db.commit()
    return {"status": "removed", "user_id": user_id}


@router.get("/{ticket_id}/activity", response_model=List[ActivityOut])
def get_activity(ticket_id: int, db: Session = Depends(get_db), _=Depends(get_current_user)):
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    return (
        db.query(TicketActivity)
        .filter(TicketActivity.ticket_id == ticket_id)
        .order_by(TicketActivity.created_at)
        .all()
    )


@router.post("/{ticket_id}/attachments", response_model=AttachmentOut)
def upload_attachment(
    ticket_id: int,
    file: UploadFile = File(...),
    comment_id: Optional[int] = Form(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")

    content = file.file.read()
    if len(content) > MAX_ATTACHMENT_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"File exceeds the {MAX_ATTACHMENT_BYTES // (1024 * 1024)} MB limit",
        )

    # Store under a unique name to avoid collisions and path-traversal via the
    # client-supplied filename; the original name is kept only as metadata.
    original = os.path.basename(file.filename or "file")
    ext = os.path.splitext(original)[1]
    stored_name = f"{uuid4().hex}{ext}"
    with open(os.path.join(UPLOAD_DIR, stored_name), "wb") as f:
        f.write(content)

    attachment = Attachment(
        ticket_id=ticket_id,
        comment_id=comment_id,
        uploaded_by_id=current_user.id,
        filename=original,
        content_type=file.content_type,
        size=len(content),
        stored_name=stored_name,
    )
    db.add(attachment)
    # Flag in the activity feed when a file rode in on an internal (staff-only) note,
    # so it reads the same as the 🔒 Internal badge on the file itself.
    internal_note = False
    if comment_id:
        linked = (
            db.query(TicketComment)
            .filter(TicketComment.id == comment_id, TicketComment.ticket_id == ticket_id)
            .first()
        )
        internal_note = bool(linked and linked.is_internal)
    detail = f"🔒 Attached {original} (internal note)" if internal_note else f"Attached {original}"
    _log_activity(db, ticket_id, current_user.id, "attachment_added", detail)
    db.commit()
    db.refresh(attachment)
    return attachment


@router.get("/{ticket_id}/attachments", response_model=List[AttachmentOut])
def list_attachments(ticket_id: int, db: Session = Depends(get_db), _=Depends(get_current_user)):
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    return (
        db.query(Attachment)
        .filter(Attachment.ticket_id == ticket_id)
        .order_by(Attachment.created_at)
        .all()
    )


@router.get("/{ticket_id}/attachments/{attachment_id}")
def download_attachment(ticket_id: int, attachment_id: int, db: Session = Depends(get_db), _=Depends(get_current_user)):
    attachment = (
        db.query(Attachment)
        .filter(Attachment.id == attachment_id, Attachment.ticket_id == ticket_id)
        .first()
    )
    if not attachment:
        raise HTTPException(status_code=404, detail="Attachment not found")
    path = os.path.join(UPLOAD_DIR, attachment.stored_name)
    if not os.path.exists(path):
        raise HTTPException(status_code=410, detail="File is no longer available")
    return FileResponse(
        path,
        filename=attachment.filename,
        media_type=attachment.content_type or "application/octet-stream",
    )


@router.delete("/{ticket_id}/attachments/{attachment_id}")
def delete_attachment(ticket_id: int, attachment_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    attachment = (
        db.query(Attachment)
        .filter(Attachment.id == attachment_id, Attachment.ticket_id == ticket_id)
        .first()
    )
    if not attachment:
        raise HTTPException(status_code=404, detail="Attachment not found")

    path = os.path.join(UPLOAD_DIR, attachment.stored_name)
    if os.path.exists(path):
        os.remove(path)
    _log_activity(db, ticket_id, current_user.id, "attachment_removed", f"Removed {attachment.filename}")
    db.delete(attachment)
    db.commit()
    return {"status": "deleted", "id": attachment_id}


@router.delete("/{ticket_id}")
def archive_ticket(ticket_id: int, db: Session = Depends(get_db),
                   current_user: User = Depends(require_admin)):
    """Soft-delete a ticket: move it to the Archive (recycle bin). Admin-only.

    The ticket disappears from every normal view but is fully recoverable with
    `restore`, until it is permanently deleted — manually or automatically after the
    retention window (see app/archive_purge.py)."""
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    if ticket.archived_at is None:
        ticket.archived_at = datetime.now(timezone.utc)
        _log_activity(db, ticket_id, current_user.id, "archived", "Moved to Archive")
        db.commit()
    return {"status": "archived", "id": ticket_id, "reference": ticket.reference}


@router.post("/{ticket_id}/restore", response_model=TicketOut)
def restore_ticket(ticket_id: int, db: Session = Depends(get_db),
                   current_user: User = Depends(require_admin)):
    """Restore an archived ticket back to its normal (active) state. Admin-only."""
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    if ticket.archived_at is not None:
        ticket.archived_at = None
        _log_activity(db, ticket_id, current_user.id, "restored", "Restored from Archive")
        db.commit()
        db.refresh(ticket)
    return ticket


def _purge_ticket(db: Session, ticket: Ticket) -> Optional[str]:
    """Permanently remove a ticket and everything under it. Caller commits.

    Comments, activities, and attachment rows cascade via the ORM; time entries,
    watchers, and the attachment files on disk are removed explicitly. Any
    sub-tickets are detached (their project link is cleared) rather than deleted."""
    ref = ticket.reference
    tid = ticket.id
    # detach sub-tickets so a project delete doesn't orphan them
    db.query(Ticket).filter(Ticket.project_id == tid).update(
        {Ticket.project_id: None}, synchronize_session=False)
    # attachment files on disk
    for a in db.query(Attachment).filter(Attachment.ticket_id == tid).all():
        p = os.path.join(UPLOAD_DIR, a.stored_name)
        if os.path.exists(p):
            try:
                os.remove(p)
            except OSError:
                pass
    # rows that don't cascade
    db.query(TimeEntry).filter(TimeEntry.ticket_id == tid).delete(synchronize_session=False)
    db.query(TicketWatcher).filter(TicketWatcher.ticket_id == tid).delete(synchronize_session=False)
    db.delete(ticket)   # cascades comments / activities / attachment rows
    return ref


@router.delete("/{ticket_id}/permanent")
def delete_ticket_permanent(ticket_id: int, db: Session = Depends(get_db),
                            current_user: User = Depends(require_admin)):
    """Permanently delete a ticket and everything under it. Admin-only. Irreversible."""
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    ref = _purge_ticket(db, ticket)
    db.commit()
    return {"status": "deleted", "id": ticket_id, "reference": ref}
