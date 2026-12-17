"""Client-facing portal API.

Every endpoint is scoped to the logged-in client user's own company (client_id)
and only ever exposes public conversation (internal staff notes are never returned).
"""
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, BackgroundTasks, Request
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session
from sqlalchemy import func, or_
from typing import List, Optional
from datetime import datetime, timedelta, timezone
from uuid import uuid4
import os
import secrets
import hashlib
from pydantic import BaseModel, EmailStr

from app.database import get_db
from app.models.ticket import Ticket, TicketComment, TicketType, TicketStatus, TicketPriority, priority_label
from app.models.attachment import Attachment
from app.models.user import User, UserRole
from app.models.magic_token import PortalMagicToken
from app.auth import _user_from_jwt, create_access_token
from app import mailer
from app.routers.tickets import (
    generate_ticket_reference, UPLOAD_DIR, MAX_ATTACHMENT_BYTES, _log_activity,
    TicketOut, CommentOut, AttachmentOut, MAX_ADDITIONAL_USERS,
)
from app.models.ticket_watcher import TicketWatcher

# Clients must never learn which Axus staff member works a case. Internal user ids
# (assignee, creator, comment author, uploader, contact/board/project links) are
# stripped from every portal response; "mine" tells the UI which items are the
# caller's own instead of exposing the author id.
_PORTAL_TICKET_EXCLUDE = {"assigned_to_id", "created_by_id", "reporter_user_id",
                          "contact_id", "board_id", "project_id"}


class PortalCommentOut(BaseModel):
    id: int
    ticket_id: int
    body: str
    mine: bool
    created_at: datetime


class PortalAttachmentOut(BaseModel):
    id: int
    ticket_id: int
    comment_id: Optional[int]
    filename: str
    content_type: Optional[str]
    size: int
    mine: bool
    created_at: datetime


def _client_visible_attachments(db, ticket_id):
    """Attachments a client may see: everything EXCEPT files posted on an internal
    (staff-only) note. Those are private to Axus, same as the note itself."""
    internal_ids = (db.query(TicketComment.id)
                    .filter(TicketComment.ticket_id == ticket_id,
                            TicketComment.is_internal == True))  # noqa: E712
    return (db.query(Attachment)
            .filter(Attachment.ticket_id == ticket_id,
                    or_(Attachment.comment_id.is_(None),
                        ~Attachment.comment_id.in_(internal_ids))))


def _portal_comment(c, user) -> PortalCommentOut:
    return PortalCommentOut(id=c.id, ticket_id=c.ticket_id, body=c.body,
                            mine=(c.author_id == user.id), created_at=c.created_at)


def _portal_attachment(a, user) -> PortalAttachmentOut:
    return PortalAttachmentOut(id=a.id, ticket_id=a.ticket_id, comment_id=a.comment_id,
                               filename=a.filename, content_type=a.content_type, size=a.size,
                               mine=(a.uploaded_by_id == user.id), created_at=a.created_at)

router = APIRouter(prefix="/api/portal", tags=["portal"])

# File types customers may attach to a ticket. Enforced server-side (the client
# `accept=` attribute is only a UI hint and can be bypassed).
ALLOWED_ATTACHMENT_EXTS = {
    ".doc", ".pdf", ".jpg", ".jpeg", ".gif", ".png", ".xls", ".docx", ".xlsx",
    ".txt", ".pcapng", ".eml", ".pcap", ".wav", ".csv", ".mp4", ".mp3", ".heic",
}


def require_client_user(request: Request, db: Session = Depends(get_db)) -> User:
    """Allow only client-portal users. Portal auth is ALWAYS the local JWT (the
    passwordless magic-link session) — customers never pass through the staff
    Authentik SSO, so this is independent of AUTH_MODE."""
    auth = request.headers.get("Authorization", "")
    token = auth[7:] if auth[:7].lower() == "bearer " else None
    user = _user_from_jwt(token, db)   # 401 if missing / invalid / expired
    if user.role != UserRole.client or user.client_id is None:
        raise HTTPException(status_code=403, detail="Client portal access only")
    return user


# ---------- passwordless magic-link sign-in ----------
MAGIC_TTL_MIN = int(os.getenv("PORTAL_MAGIC_TTL_MIN", "15"))
PORTAL_SESSION_MIN = int(os.getenv("PORTAL_SESSION_MIN", str(30 * 24 * 60)))  # 30 days
PORTAL_URL = os.getenv("PORTAL_URL") or "https://service.axustechnologies.com/portal"
_NEUTRAL = {"ok": True, "message": "If that email is on file, a sign-in link is on its way."}


class MagicRequestIn(BaseModel):
    email: EmailStr


class MagicVerifyIn(BaseModel):
    token: str


def _hash_token(raw: str) -> str:
    return hashlib.sha256((raw or "").encode("utf-8")).hexdigest()


# ---------- password sign-in (optional, alongside the magic link) ----------
from app import password_policy as pwpolicy  # noqa: E402

_NOT_ENABLED_MSG = ("Password login must be enabled by Axus staff. Please use the "
                    "email sign-in link, or contact us to enable it.")


def password_login_active(db: Session, user: User) -> bool:
    """Effective capability = business toggle OR per-user toggle (inheritance)."""
    if getattr(user, "password_login_enabled", False):
        return True
    from app.models.client import Client
    if user.client_id:
        c = db.query(Client).filter(Client.id == user.client_id).first()
        if c and getattr(c, "password_login_enabled", False):
            return True
    return False


class PasswordLoginIn(BaseModel):
    email: EmailStr
    password: str


class SetPasswordIn(BaseModel):
    new_password: str
    current_password: Optional[str] = None


@router.post("/auth/password-login")
def password_login(data: PasswordLoginIn, db: Session = Depends(get_db)):
    """Sign in with email + password (an alternative to the magic link). Only
    works for client users the staff have enabled for password login."""
    email = (data.email or "").strip().lower()
    rem = pwpolicy.lockout_remaining(email)
    if rem > 0:
        mins = max(1, rem // 60)
        raise HTTPException(status_code=429,
                            detail=f"Too many attempts. Try again in {mins} minute{'s' if mins != 1 else ''}, "
                                   f"or use the email sign-in link.")
    user = (db.query(User)
            .filter(func.lower(User.email) == email, User.is_active == True).first())  # noqa: E712
    generic = "Incorrect email or password."
    if not user or user.role != UserRole.client or user.client_id is None:
        # Count the miss to slow enumeration, then answer generically.
        pwpolicy.register_failure(email)
        raise HTTPException(status_code=401, detail=generic)
    if not password_login_active(db, user):
        raise HTTPException(status_code=403, detail=_NOT_ENABLED_MSG)
    if not user.hashed_password:
        raise HTTPException(status_code=403,
                            detail="No password is set for this account yet. Please use the email "
                                   "sign-in link, or contact Axus staff to set one.")
    if not pwpolicy.verify_password(data.password, user.hashed_password):
        locked = pwpolicy.register_failure(email)
        if locked > 0:
            raise HTTPException(status_code=429,
                                detail=f"Too many attempts. This account is locked for "
                                       f"{pwpolicy.LOCKOUT_MIN} minutes. Use the email sign-in link instead.")
        raise HTTPException(status_code=401, detail=generic)
    pwpolicy.clear_failures(email)
    must_change = bool(user.must_change_password) or pwpolicy.is_expired(user)
    token = create_access_token({"sub": user.id}, expires_minutes=PORTAL_SESSION_MIN)
    return {
        "access_token": token,
        "token_type": "bearer",
        "must_change_password": must_change,
        "expiry_warning": None if must_change else pwpolicy.expiry_warning(user),
    }


@router.post("/auth/set-password")
def set_password(data: SetPasswordIn, db: Session = Depends(get_db),
                 user: User = Depends(require_client_user)):
    """Create or change the caller's own password. Required current password for a
    voluntary change; skipped when a change is forced (first login / expired)."""
    forced = bool(user.must_change_password) or pwpolicy.is_expired(user)
    new_pw = data.new_password or ""
    if not forced:
        if not user.hashed_password:
            raise HTTPException(status_code=400,
                                detail="No password is set. Ask Axus staff to set one for you first.")
        if not data.current_password or not pwpolicy.verify_password(data.current_password, user.hashed_password):
            raise HTTPException(status_code=400, detail="Your current password is incorrect.")
    err = pwpolicy.validate_complexity(new_pw)
    if err:
        raise HTTPException(status_code=400, detail=err)
    if pwpolicy.reused_recently(db, user.id, new_pw, user.hashed_password):
        raise HTTPException(status_code=400,
                            detail=f"You can't reuse one of your last {pwpolicy.HISTORY_DEPTH} passwords.")
    pwpolicy.record_password(db, user, new_pw)
    db.commit()
    return {"ok": True}


@router.post("/auth/request")
def magic_request(data: MagicRequestIn, background: BackgroundTasks, db: Session = Depends(get_db)):
    """Email a one-time sign-in link — invite-only (only existing client users get one)
    and non-enumerating (always the same neutral response)."""
    email = (data.email or "").strip().lower()
    user = (db.query(User)
            .filter(func.lower(User.email) == email, User.is_active == True).first())  # noqa: E712
    if not user or user.role != UserRole.client or user.client_id is None:
        return _NEUTRAL
    from app import notify
    if notify.client_blocked(user.email):   # pre-production: only allow-listed test clients
        return _NEUTRAL
    raw = secrets.token_urlsafe(32)
    db.add(PortalMagicToken(
        user_id=user.id, token_hash=_hash_token(raw),
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=MAGIC_TTL_MIN),
    ))
    db.commit()
    link = f"{PORTAL_URL}?login={raw}"
    name = user.full_name or "there"
    body = (f"Hi {name},\n\n"
            f"Use this link to sign in to the Axus support portal:\n\n{link}\n\n"
            f"It works once and expires in {MAGIC_TTL_MIN} minutes. If you didn't request "
            f"it, you can safely ignore this email.\n\n— Axus Technologies\n")
    html = _magic_link_html(name, link)
    background.add_task(mailer.send_email, user.email,
                        "Your Axus support portal sign-in link", body, html)
    return _NEUTRAL


AXUS_LOGO_URL = "https://service.axustechnologies.com/static/axus-logo.png"


def _magic_link_html(name: str, link: str) -> str:
    """Branded HTML for the passwordless sign-in email (Axus logo + button)."""
    import html as _h
    n = _h.escape(name)
    l = _h.escape(link, quote=True)
    return f"""\
<!doctype html><html><body style="margin:0;padding:0;background:#f4f5f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 12px;">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#1f2430;">
    <tr><td style="padding:28px 32px 8px;">
      <img src="{AXUS_LOGO_URL}" alt="Axus Technologies" height="34" style="height:34px;display:block;border:0;" />
    </td></tr>
    <tr><td style="padding:8px 32px 0;">
      <h1 style="margin:12px 0 4px;font-size:19px;color:#1f2430;">Sign in to the Axus support portal</h1>
      <p style="margin:12px 0 0;font-size:14px;line-height:1.55;color:#3a4150;">Hi {n},</p>
      <p style="margin:10px 0 22px;font-size:14px;line-height:1.55;color:#3a4150;">Use the button below to sign in. It works once and expires in {MAGIC_TTL_MIN} minutes.</p>
      <table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:8px;background:#f26722;">
        <a href="{l}" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">Sign in to the portal</a>
      </td></tr></table>
      <p style="margin:22px 0 0;font-size:12.5px;line-height:1.5;color:#6b7280;">If the button doesn't work, copy and paste this link into your browser:</p>
      <p style="margin:6px 0 0;font-size:12.5px;line-height:1.5;word-break:break-all;"><a href="{l}" style="color:#f26722;">{l}</a></p>
      <p style="margin:22px 0 0;font-size:12.5px;line-height:1.5;color:#6b7280;">If you didn't request this, you can safely ignore this email.</p>
    </td></tr>
    <tr><td style="padding:24px 32px 28px;border-top:1px solid #eef0f3;margin-top:20px;">
      <p style="margin:16px 0 0;font-size:12px;color:#9aa1ac;">Axus Technologies &middot; Simplifying IT</p>
    </td></tr>
  </table>
</td></tr>
</table>
</body></html>"""


# ---------- staff-sent portal invite ----------
INVITE_TTL_DAYS = int(os.getenv("PORTAL_INVITE_TTL_DAYS", "7"))


def send_portal_invite(db: Session, user: User) -> str:
    """Email a client user a welcome invite to the portal with a single-use sign-in
    link valid for INVITE_TTL_DAYS. Called by staff (admin) actions only.
    Returns "sent", or raises HTTPException with the reason it can't be sent."""
    if not user.is_active:
        raise HTTPException(status_code=400, detail="This user is inactive. Activate them first.")
    if user.role != UserRole.client or user.client_id is None:
        raise HTTPException(status_code=400,
                            detail="Invites are for portal users linked to a business.")
    from app import notify
    if notify.client_blocked(user.email):
        raise HTTPException(status_code=400,
                            detail="Client emails are restricted to the test allow-list right now.")
    if not mailer.is_configured():
        raise HTTPException(status_code=503, detail="Email isn't configured on this server.")
    raw = secrets.token_urlsafe(32)
    db.add(PortalMagicToken(
        user_id=user.id, token_hash=_hash_token(raw),
        expires_at=datetime.now(timezone.utc) + timedelta(days=INVITE_TTL_DAYS),
    ))
    db.commit()
    link = f"{PORTAL_URL}?login={raw}"
    name = user.full_name or "there"
    days = f"{INVITE_TTL_DAYS} day" + ("" if INVITE_TTL_DAYS == 1 else "s")
    body = (f"Hi {name},\n\n"
            f"You've been given access to the Axus Service Desk portal, where you can open "
            f"new support requests, add replies and files, and follow the status of your cases.\n\n"
            f"Sign in here (this link works once and expires in {days}):\n{link}\n\n"
            f"After that, go to {PORTAL_URL}, enter your email address ({user.email}), and we'll "
            f"send you a sign-in link. No password is needed.\n\n"
            f"Axus Technologies\n")
    ok = mailer.send_email(user.email, "You're invited to the Axus Service Desk portal",
                           body, _invite_html(name, user.email, link, days))
    if ok is False:
        raise HTTPException(status_code=502, detail="The invite email could not be sent. Try again.")
    return "sent"


def _invite_html(name: str, email: str, link: str, days: str) -> str:
    import html as _h
    n, e = _h.escape(name), _h.escape(email)
    l = _h.escape(link, quote=True)
    p = _h.escape(PORTAL_URL, quote=True)
    return f"""\
<!doctype html><html><body style="margin:0;padding:0;background:#f4f5f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 12px;">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#1f2430;">
    <tr><td style="padding:28px 32px 8px;">
      <img src="{AXUS_LOGO_URL}" alt="Axus Technologies" height="34" style="height:34px;display:block;border:0;" />
    </td></tr>
    <tr><td style="padding:8px 32px 0;">
      <h1 style="margin:12px 0 4px;font-size:19px;color:#1f2430;">You're invited to the Axus Service Desk portal</h1>
      <p style="margin:12px 0 0;font-size:14px;line-height:1.55;color:#3a4150;">Hi {n},</p>
      <p style="margin:10px 0 0;font-size:14px;line-height:1.55;color:#3a4150;">You've been given access to the Axus Service Desk portal. There you can open new support requests, add replies and files, and follow the status of your cases.</p>
      <p style="margin:10px 0 22px;font-size:14px;line-height:1.55;color:#3a4150;">Use the button below to sign in. It works once and expires in {days}.</p>
      <table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:8px;background:#f26722;">
        <a href="{l}" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">Sign in to the portal</a>
      </td></tr></table>
      <p style="margin:22px 0 0;font-size:13px;line-height:1.55;color:#3a4150;"><strong>Next time:</strong> go to <a href="{p}" style="color:#f26722;">{p}</a>, enter your email address ({e}), and we'll send you a sign-in link. No password is needed.</p>
      <p style="margin:18px 0 0;font-size:12.5px;line-height:1.5;color:#6b7280;">If the button doesn't work, copy and paste this link into your browser:</p>
      <p style="margin:6px 0 0;font-size:12.5px;line-height:1.5;word-break:break-all;"><a href="{l}" style="color:#f26722;">{l}</a></p>
    </td></tr>
    <tr><td style="padding:24px 32px 28px;border-top:1px solid #eef0f3;margin-top:20px;">
      <p style="margin:16px 0 0;font-size:12px;color:#9aa1ac;">Axus Technologies &middot; Simplifying IT</p>
    </td></tr>
  </table>
</td></tr>
</table>
</body></html>"""


@router.post("/auth/verify")
def magic_verify(data: MagicVerifyIn, db: Session = Depends(get_db)):
    """Redeem a magic link (single-use) and mint a 30-day portal session token."""
    rec = (db.query(PortalMagicToken)
           .filter(PortalMagicToken.token_hash == _hash_token(data.token)).first())
    now = datetime.now(timezone.utc)
    if not rec or rec.used_at is not None or rec.expires_at < now:
        raise HTTPException(status_code=400,
                            detail="This sign-in link is invalid or has expired. Please request a new one.")
    user = db.query(User).filter(User.id == rec.user_id, User.is_active == True).first()
    if not user or user.role != UserRole.client:
        raise HTTPException(status_code=400, detail="This sign-in link is no longer valid.")
    rec.used_at = now
    db.commit()
    token = create_access_token({"sub": user.id}, expires_minutes=PORTAL_SESSION_MIN)
    return {"access_token": token, "token_type": "bearer"}


def _can_see(db: Session, ticket: Ticket, user: User) -> bool:
    """Per-USER visibility: a client sees a ticket in the portal ONLY if they
    opened it (reporter/creator). Belonging to the same company is NOT enough,
    and being added as a participant is NOT enough either — participants receive
    updates by email only, they do not get portal access to the ticket."""
    return ticket.reporter_user_id == user.id or ticket.created_by_id == user.id


def _owned_ticket(db: Session, ticket_id: int, user: User) -> Ticket:
    """Fetch a ticket only if it's visible to this user (see `_can_see`), else 404."""
    ticket = db.query(Ticket).filter(Ticket.id == ticket_id).first()
    if not ticket or ticket.archived_at is not None or not _can_see(db, ticket, user):
        raise HTTPException(status_code=404, detail="Ticket not found")
    return ticket


class PortalTicketIn(BaseModel):
    title: str
    description: Optional[str] = None
    category: Optional[str] = None
    priority: str = "medium"
    contact_address: Optional[str] = None
    contact_phone: Optional[str] = None
    po_number: Optional[str] = None
    work_requested_by: Optional[str] = None


class PortalReplyIn(BaseModel):
    body: Optional[str] = None
    close: bool = False   # client closes the case (with the inline legal confirmation)


class PortalPriorityIn(BaseModel):
    priority: str


# Clients may ESCALATE (raise) a ticket's priority, never lower it.
_PRIORITY_RANK = {"question": -1, "low": 0, "medium": 1, "high": 2, "critical": 3}


def _prio_str(p) -> str:
    return (p.value if hasattr(p, "value") else str(p or "medium")).lower()


@router.get("/me")
def whoami(user: User = Depends(require_client_user), db: Session = Depends(get_db)):
    from app.models.client import Client
    client = db.query(Client).filter(Client.id == user.client_id).first()
    role = user.role.value if hasattr(user.role, "value") else user.role
    return {
        "id": user.id,
        "role": role,
        "full_name": user.full_name,
        "email": user.email,
        "phone": user.phone or None,
        "company": client.company_name if client else None,
        "is_multi_user": bool(getattr(user, "is_multi_user", False)),
        "password_login_active": password_login_active(db, user),
        "has_password": bool(user.hashed_password),
        "must_change_password": bool(user.must_change_password) or pwpolicy.is_expired(user),
        "password_expiry_warning": pwpolicy.expiry_warning(user),
    }


@router.get("/tickets", response_model=List[TicketOut],
            response_model_exclude={"__all__": _PORTAL_TICKET_EXCLUDE})
def my_tickets(
    status: Optional[str] = None,
    db: Session = Depends(get_db),
    user: User = Depends(require_client_user),
):
    # Per-user scoping: only tickets this user opened (reporter/creator).
    # Participants are notified by email but do not see tickets in the portal.
    q = db.query(Ticket).filter(
        Ticket.archived_at.is_(None),
        or_(
            Ticket.reporter_user_id == user.id,
            Ticket.created_by_id == user.id,
        ))
    if status:
        q = q.filter(Ticket.status == status)
    return q.order_by(Ticket.created_at.desc()).all()


@router.post("/tickets", response_model=TicketOut, response_model_exclude=_PORTAL_TICKET_EXCLUDE)
def submit_ticket(
    data: PortalTicketIn,
    background: BackgroundTasks,
    db: Session = Depends(get_db),
    user: User = Depends(require_client_user),
):
    address = (data.contact_address or "").strip() or None   # optional
    phone = (data.contact_phone or "").strip() or None       # optional
    po = (data.po_number or "").strip() or None               # optional
    requested_by = (data.work_requested_by or "").strip() or None
    # Shared "multi-user" logins must say which person the work is for.
    if getattr(user, "is_multi_user", False) and not requested_by:
        raise HTTPException(status_code=400,
                            detail="Please enter who the work is being requested by.")
    ticket = Ticket(
        title=data.title,
        description=data.description,
        category=data.category,
        priority=data.priority,
        contact_address=address,
        contact_phone=phone,
        po_number=po,
        work_requested_by=requested_by,
        client_id=user.client_id,        # forced to the user's own company
        created_by_id=user.id,
        reporter_user_id=user.id,         # the client who opened it (for scoping + participants)
        ticket_type=TicketType.standard,
        origin="client_portal",
    )
    from app.models.board import default_board_id
    ticket.board_id = default_board_id(db)
    db.add(ticket)
    ticket.reference = generate_ticket_reference(db)
    db.flush()
    _log_activity(db, ticket.id, user.id, "created", f"Submitted via portal: {ticket.title}")
    db.commit()
    db.refresh(ticket)
    from app import notify
    background.add_task(notify.notify_new_ticket, ticket.id)       # staff intake (info@)
    background.add_task(notify.notify_ticket_received, ticket.id)  # client acknowledgement
    return ticket


@router.get("/tickets/{ticket_id}", response_model=TicketOut, response_model_exclude=_PORTAL_TICKET_EXCLUDE)
def view_ticket(ticket_id: int, db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    return _owned_ticket(db, ticket_id, user)


@router.get("/tickets/{ticket_id}/comments", response_model=List[PortalCommentOut])
def ticket_comments(ticket_id: int, db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    _owned_ticket(db, ticket_id, user)
    # Clients only ever see public replies, never internal staff notes.
    rows = (
        db.query(TicketComment)
        .filter(TicketComment.ticket_id == ticket_id, TicketComment.is_internal == False)  # noqa: E712
        .order_by(TicketComment.created_at)
        .all()
    )
    return [_portal_comment(c, user) for c in rows]


@router.post("/tickets/{ticket_id}/comments")
def reply(ticket_id: int, data: PortalReplyIn, background: BackgroundTasks,
          db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    from app import notify
    t = _owned_ticket(db, ticket_id, user)
    # Closed cases are read-only for clients — no replies, no re-close.
    if t.status == TicketStatus.closed:
        raise HTTPException(status_code=409, detail="This case is closed. Please open a new ticket for further help.")
    body = (data.body or "").strip()
    # Clients must always add a note in the Conversation field — both to post a
    # reply and to close a case.
    if not body:
        detail = ("Please add a note in the Conversation field before closing the case."
                  if data.close else "Please enter your message before posting.")
        raise HTTPException(status_code=400, detail=detail)
    comment = None
    if body:
        comment = TicketComment(ticket_id=ticket_id, author_id=user.id, body=body, is_internal=False)
        db.add(comment)
        _log_activity(db, ticket_id, user.id, "comment_added", "Client replied via portal")
    closed = False
    if data.close and t.status != TicketStatus.closed:
        t.status = TicketStatus.closed
        t.closed_at = datetime.now(timezone.utc)
        _log_activity(db, ticket_id, user.id, "status_changed", "Client closed the case via portal")
        closed = True
    # A child comment doesn't trigger Ticket.onupdate, so bump updated_at explicitly
    # — the queue/list "Updated" time must reflect the latest activity.
    if comment or closed:
        t.updated_at = datetime.now(timezone.utc)
    db.commit()
    if comment:
        db.refresh(comment)
    if closed:
        # One combined email: the final reply (if any) + the close notice, staff -> info@.
        background.add_task(notify.notify_participants_closed, ticket_id, body, user.id, user.full_name)
    elif comment:
        background.add_task(notify.notify_customer_reply, ticket_id)  # staff broadcast (held by NOTIFY_ENABLED)
        background.add_task(notify.notify_participants_reply, ticket_id, body, user.id, user.full_name)
    return {"ok": True, "closed": closed, "comment_id": (comment.id if comment else None)}


@router.patch("/tickets/{ticket_id}/priority")
def raise_priority(ticket_id: int, data: PortalPriorityIn, background: BackgroundTasks,
                   db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    """Client-side escalation: raise a ticket's priority only (never lower it)."""
    from app import notify
    t = _owned_ticket(db, ticket_id, user)
    if t.status == TicketStatus.closed:
        raise HTTPException(status_code=409, detail="This case is closed.")
    new = (data.priority or "").strip().lower()
    if new not in _PRIORITY_RANK:
        raise HTTPException(status_code=400, detail="Invalid priority.")
    cur = _prio_str(t.priority)
    if _PRIORITY_RANK[new] <= _PRIORITY_RANK.get(cur, 1):
        raise HTTPException(status_code=400, detail="You can only raise the priority, not lower it.")
    t.priority = TicketPriority(new)
    _log_activity(db, ticket_id, user.id, "priority_changed",
                  f"Client raised priority from {priority_label(cur)} to {priority_label(new)}")
    db.commit()
    # Notify staff + participants of the escalation (assignee, else info@).
    background.add_task(notify.notify_participants_update, ticket_id,
                        f"Priority raised to {priority_label(new)}.", user.id, user.full_name)
    return {"ok": True, "priority": new}


# ----- Participants (people on a ticket) — clients may add colleagues from their org -----

class ParticipantIn(BaseModel):
    user_id: Optional[int] = None   # an existing member of the caller's business
    email: Optional[str] = None     # or any other person's email
    name: Optional[str] = None      # optional display name for a new email participant


def _participant(u: User, is_reporter: bool) -> dict:
    return {"id": u.id, "full_name": u.full_name, "email": u.email, "is_reporter": is_reporter}


@router.get("/tickets/{ticket_id}/participants")
def list_participants(ticket_id: int, db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    t = _owned_ticket(db, ticket_id, user)
    out = []
    if t.reporter_user_id:
        r = db.query(User).filter(User.id == t.reporter_user_id).first()
        if r:
            out.append(_participant(r, True))
    for u in (db.query(User).join(TicketWatcher, TicketWatcher.user_id == User.id)
              .filter(TicketWatcher.ticket_id == ticket_id).order_by(User.full_name).all()):
        if u.role != UserRole.client:
            continue   # Axus staff on a ticket are never shown to the client
        out.append(_participant(u, False))
    return out


@router.get("/org-users")
def org_users(db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    """People from the caller's own company they can add as participants."""
    rows = (db.query(User)
            .filter(User.client_id == user.client_id, User.role == UserRole.client,
                    User.is_active == True, User.id != user.id)  # noqa: E712
            .order_by(User.full_name).all())
    return [{"id": u.id, "full_name": u.full_name, "email": u.email} for u in rows]


@router.post("/tickets/{ticket_id}/participants")
def add_participant(ticket_id: int, data: ParticipantIn, background: BackgroundTasks,
                    db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    t = _owned_ticket(db, ticket_id, user)
    if t.status == TicketStatus.closed:
        raise HTTPException(status_code=409, detail="This case is closed.")
    target = None
    if data.user_id:
        # an existing member of the caller's own business
        target = db.query(User).filter(User.id == data.user_id,
                                       User.client_id == user.client_id).first()
        if not target:
            raise HTTPException(status_code=400, detail="That person isn't in your organization.")
    elif data.email:
        # any other person, by email — reuse an existing account or create a light one
        em = (data.email or "").strip().lower()
        if "@" not in em or "." not in em.rsplit("@", 1)[-1]:
            raise HTTPException(status_code=400, detail="Enter a valid email address.")
        target = db.query(User).filter(User.email.ilike(em)).first()
        if not target:
            target = User(email=em, full_name=(data.name or "").strip() or em.split("@")[0],
                          hashed_password="", role=UserRole.client, client_id=user.client_id)
            db.add(target)
            db.flush()
    else:
        raise HTTPException(status_code=400, detail="Choose a colleague or enter an email address.")
    if target.id == t.reporter_user_id:
        raise HTTPException(status_code=400, detail="That person opened the ticket and is already on it.")
    if db.query(TicketWatcher).filter(TicketWatcher.ticket_id == ticket_id,
                                      TicketWatcher.user_id == target.id).first():
        raise HTTPException(status_code=400, detail="That person is already a participant.")
    if db.query(TicketWatcher).filter(TicketWatcher.ticket_id == ticket_id).count() >= MAX_ADDITIONAL_USERS:
        raise HTTPException(status_code=400, detail=f"A ticket can have at most {MAX_ADDITIONAL_USERS} added participants.")
    db.add(TicketWatcher(ticket_id=ticket_id, user_id=target.id))
    _log_activity(db, ticket_id, user.id, "participant_added", f"{user.full_name} added {target.full_name} to the ticket")
    db.commit()
    from app import notify
    background.add_task(notify.notify_participant_added, ticket_id, target.id, user.id)
    return _participant(target, False)


@router.delete("/tickets/{ticket_id}/participants/{user_id}")
def remove_participant(ticket_id: int, user_id: int, db: Session = Depends(get_db),
                       user: User = Depends(require_client_user)):
    t = _owned_ticket(db, ticket_id, user)
    if t.status == TicketStatus.closed:
        raise HTTPException(status_code=409, detail="This case is closed.")
    if user_id == t.reporter_user_id:
        raise HTTPException(status_code=400, detail="The person who opened the ticket can't be removed.")
    w = db.query(TicketWatcher).filter(TicketWatcher.ticket_id == ticket_id,
                                       TicketWatcher.user_id == user_id).first()
    if not w:
        raise HTTPException(status_code=404, detail="Participant not found")
    db.delete(w)
    _log_activity(db, ticket_id, user.id, "participant_removed", f"{user.full_name} removed a participant")
    db.commit()
    return {"status": "removed", "user_id": user_id}


@router.get("/tickets/{ticket_id}/attachments", response_model=List[PortalAttachmentOut])
def list_attachments(ticket_id: int, db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    _owned_ticket(db, ticket_id, user)
    rows = _client_visible_attachments(db, ticket_id).order_by(Attachment.created_at).all()
    return [_portal_attachment(a, user) for a in rows]


@router.post("/tickets/{ticket_id}/attachments", response_model=PortalAttachmentOut)
def upload_attachment(
    ticket_id: int,
    file: UploadFile = File(...),
    comment_id: Optional[int] = Form(None),   # tie the file to the reply it was posted with
    db: Session = Depends(get_db),
    user: User = Depends(require_client_user),
):
    t = _owned_ticket(db, ticket_id, user)
    if t.status == TicketStatus.closed:
        raise HTTPException(status_code=409, detail="This case is closed.")
    # Only allow linking to a public comment that belongs to this same ticket.
    link_comment_id = None
    if comment_id:
        c = (db.query(TicketComment)
             .filter(TicketComment.id == comment_id,
                     TicketComment.ticket_id == ticket_id,
                     TicketComment.is_internal == False).first())  # noqa: E712
        if c:
            link_comment_id = c.id
    original = os.path.basename(file.filename or "file")
    ext = os.path.splitext(original)[1].lower()
    if ext not in ALLOWED_ATTACHMENT_EXTS:
        allowed = ", ".join(sorted(e[1:] for e in ALLOWED_ATTACHMENT_EXTS))
        raise HTTPException(status_code=400,
                            detail=f"File type not allowed. Accepted formats: {allowed}")
    content = file.file.read()
    if len(content) > MAX_ATTACHMENT_BYTES:
        raise HTTPException(status_code=413, detail=f"File exceeds the {MAX_ATTACHMENT_BYTES // (1024 * 1024)} MB limit")

    stored_name = f"{uuid4().hex}{ext}"
    with open(os.path.join(UPLOAD_DIR, stored_name), "wb") as f:
        f.write(content)

    attachment = Attachment(
        ticket_id=ticket_id,
        comment_id=link_comment_id,
        uploaded_by_id=user.id,
        filename=original,
        content_type=file.content_type,
        size=len(content),
        stored_name=stored_name,
    )
    db.add(attachment)
    _log_activity(db, ticket_id, user.id, "attachment_added", f"Client attached {original}")
    db.commit()
    db.refresh(attachment)
    return _portal_attachment(attachment, user)


@router.get("/tickets/{ticket_id}/attachments/{attachment_id}")
def download_attachment(ticket_id: int, attachment_id: int, db: Session = Depends(get_db), user: User = Depends(require_client_user)):
    _owned_ticket(db, ticket_id, user)
    attachment = (
        _client_visible_attachments(db, ticket_id)
        .filter(Attachment.id == attachment_id)
        .first()
    )
    if not attachment:   # internal-note files 404 exactly like a missing file
        raise HTTPException(status_code=404, detail="Attachment not found")
    path = os.path.join(UPLOAD_DIR, attachment.stored_name)
    if not os.path.exists(path):
        raise HTTPException(status_code=410, detail="File is no longer available")
    return FileResponse(path, filename=attachment.filename, media_type=attachment.content_type or "application/octet-stream")
