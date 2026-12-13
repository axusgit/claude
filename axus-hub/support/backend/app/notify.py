"""Staff email notifications for ticket events, sent from support@axustechnologies.com
via app.mailer (the O365 SMTP relay).

Events:
  * new ticket   -> the assignee if assigned at creation, otherwise all active staff
  * assignment   -> the newly assigned staff member
  * customer reply -> the assignee (or all staff if unassigned, so nobody is left waiting)

All functions are best-effort and swallow their own errors, so they are safe to run
as FastAPI BackgroundTasks or from the email-poller thread. Disable with NOTIFY_ENABLED=0.
"""
import os

from app.database import SessionLocal
from app.models.ticket import Ticket, priority_label
from app.models.user import User, UserRole
from app import mailer

# System/automation accounts that should never receive notifications.
SYS_EMAILS = {"email-intake@axustechnologies.com"}
STAFF_ROLES = (UserRole.admin, UserRole.technician)
# Every new ticket is also emailed here (the ticket intake inbox).
NEW_TICKET_INBOX = os.getenv("NEW_TICKET_INBOX", "info@axustechnologies.com")
# Internal staff owners CC'd on EVERY ticket event (new, assignment, reply, update,
# closure) for ALL tickets — including ones assigned to a specific tech — so they get
# full visibility straight from the app, independent of the info@ mailbox forward.
# Override with STAFF_CC (comma-separated); set empty to disable.
STAFF_CC = [e.strip() for e in (os.getenv(
    "STAFF_CC", "acarr@axustechnologies.com,jkahajas@axustechnologies.com"
).split(",")) if e.strip()]


def _author_email(db, author_id) -> str:
    """Lower-cased email of the user who performed an action, or '' — used to avoid
    CC'ing someone about their own action."""
    if not author_id:
        return ""
    u = db.query(User).filter(User.id == author_id).first()
    return (u.email or "").lower() if u and u.email else ""


def _client_allowlist():
    """Pre-production guard: when CLIENT_NOTIFY_ALLOW is set, client-facing emails
    go ONLY to those addresses (staff emails are never affected). Empty/unset = no
    restriction (production behaviour)."""
    raw = (os.getenv("CLIENT_NOTIFY_ALLOW") or "").strip()
    if not raw:
        return None
    return {e.strip().lower() for e in raw.split(",") if e.strip()}


def client_blocked(email) -> bool:
    allow = _client_allowlist()
    return allow is not None and (email or "").lower() not in allow


def _enabled() -> bool:
    return os.getenv("NOTIFY_ENABLED", "1") == "1" and mailer.is_configured()


def _to(recips):
    """Soft-launch guard: if NOTIFY_ONLY is set, every notification is redirected to
    that single address instead of the computed recipients. Set it empty to fan out
    to the whole team. Returns the (possibly overridden) recipient list."""
    only = (os.getenv("NOTIFY_ONLY") or "").strip()
    if only:
        return [only]
    return recips


def _ticket_url() -> str:
    # Staff app lives on the clean service domain (STAFF_URL overrides).
    return (os.getenv("STAFF_URL") or "https://service.axustechnologies.com/staff").strip()


def _v(x):
    return x.value if hasattr(x, "value") else x


def _biz(t) -> str:
    """Business name for email subjects; em-dash when unknown."""
    return (t.client.company_name if t.client else "") or "—"


def _contact_fields(db, t):
    """Resolve the 'Opened By', phone and address for a ticket. Prefers what the
    reporter actually typed when opening the case (portal contact_phone/contact_address),
    then falls back to the reporter's user record, the legacy email-intake contact, and
    finally the business record. Returns (opened_by, opened_email, phone, address) — any
    may be ''. Name and email are kept separate so the body can put them on their own
    short lines (a long combined line gets re-wrapped by Outlook on plain-text/forwarded
    copies)."""
    from app.models.contact import Contact
    reporter = t.reporter if t.reporter_user_id else None
    contact = None
    if t.contact_id:
        contact = db.query(Contact).filter(Contact.id == t.contact_id).first()

    # Opened By: whoever reported it, else the legacy contact, else creator.
    opened_by = ""
    opened_email = ""
    person = reporter or contact or (t.created_by if t.created_by_id else None)
    if person:
        name = (getattr(person, "full_name", "") or "").strip()
        email = (getattr(person, "email", "") or "").strip()
        opened_by = name or email            # primary line: the name (or email if no name)
        opened_email = email if name else "" # separate line only when it isn't the primary

    # Phone: portal-provided first, then reporter, contact, then the business (+ext).
    phone = (t.contact_phone or "").strip()
    if not phone and reporter:
        phone = (reporter.phone or "").strip()
    if not phone and contact:
        phone = (contact.phone or "").strip()
    if not phone and t.client:
        phone = (t.client.phone or "").strip()
        if phone and getattr(t.client, "ext", None):
            phone = f"{phone} x{t.client.ext}"

    # Address: portal-provided first, then the business location.
    address = (t.contact_address or "").strip()
    if not address and t.client:
        address = (t.client.address or "").strip()

    return opened_by, opened_email, phone, address


def _staff_emails(db, exclude_id=None):
    # Accounts parked in the hidden "Dummy Business" (e.g. the Authentik default
    # admin) never receive staff notifications.
    from app.models.client import Client
    hidden = {c.id for c in db.query(Client.id).filter(Client.company_name == "Dummy Business").all()}
    out = set()
    for u in db.query(User).filter(User.role.in_(STAFF_ROLES), User.is_active == True).all():  # noqa: E712
        if (u.id == exclude_id or not u.email or u.email.lower() in SYS_EMAILS
                or u.client_id in hidden):
            continue
        out.add(u.email)
    return sorted(out)


def _body(t, lead: str, include_desc: bool = False, include_contact: bool = False,
          db=None) -> str:
    client = t.client.company_name if t.client else "—"
    url = _ticket_url()
    desc = (t.description or "").strip()
    contact_lines = ""
    if include_contact and db is not None:
        opened_by, opened_email, phone, address = _contact_fields(db, t)
        if opened_by:
            contact_lines += f"Opened By: {opened_by}\n"
        if opened_email:
            contact_lines += f"Email:     {opened_email}\n"
        requested = (getattr(t, "work_requested_by", None) or "").strip()
        if requested:
            contact_lines += f"Work Requested By: {requested}\n"
        if phone:
            contact_lines += f"Phone:     {phone}\n"
        if address:
            # Keep multi-line addresses aligned under the label.
            addr = address.replace("\n", "\n           ")
            contact_lines += f"Address:   {addr}\n"
    return (f"{lead}\n\n"
            f"Ref:      {t.reference}\n"
            f"Subject:  {t.title}\n"
            f"Business: {client}\n"
            f"Priority: {priority_label(t.priority)}\n"
            f"Status:   {_v(t.status)}\n"
            + contact_lines
            + (f"\nDescription:\n{desc}\n" if include_desc and desc else "")
            + (f"\nOpen it: {url}\n" if url else ""))


def _body_html(text: str) -> str:
    """HTML alternative for the plain-text staff notifications.

    The breaks are encoded as hard <br> tags and the aligned padding as &nbsp;, not as
    raw newlines/spaces. That matters because an auto-forward rule (info@) re-renders
    the HTML and collapses ordinary whitespace — raw newlines inside a <pre> get lost,
    but <br> and &nbsp; survive. Wrapped in a <pre> with no font set, so the direct
    copy still shows in the client's default fixed-width font (the look you approved)."""
    import html as _h
    import re
    esc = _h.escape(text)
    esc = re.sub(r" {2,}", lambda m: "&nbsp;" * len(m.group(0)), esc)  # keep column alignment
    esc = esc.replace("\n", "<br>")                                    # breaks survive forwarding
    return (f'<pre style="margin:0;white-space:pre-wrap;word-break:break-word;">'
            f'{esc}</pre>')


def notify_new_ticket(ticket_id: int, exclude_user_id=None):
    if not _enabled():
        return
    db = SessionLocal()
    try:
        t = db.query(Ticket).filter(Ticket.id == ticket_id).first()
        if not t:
            return
        # New tickets go to the intake inbox (info@, monitored) plus the internal
        # owners (acarr@/jkahajas@) so they're copied directly.
        recips = ([NEW_TICKET_INBOX] if NEW_TICKET_INBOX else [])
        seen = {r.lower() for r in recips}
        for cc in STAFF_CC:
            if cc.lower() not in seen and cc.lower() not in SYS_EMAILS:
                seen.add(cc.lower())
                recips.append(cc)
        if recips:
            text = _body(t, "A new ticket was created.", include_desc=True,
                         include_contact=True, db=db)
            mailer.send_email(_to(recips), f"[New] {t.reference} · {_biz(t)} · {t.title}",
                              text, _body_html(text))
    except Exception as e:
        print(f"[notify] new_ticket failed: {e}", flush=True)
    finally:
        db.close()


def notify_assignment(ticket_id: int, assignee_id: int, by_user_id=None):
    if not _enabled() or assignee_id == by_user_id:
        return  # someone assigning a ticket to themselves doesn't need an email
    db = SessionLocal()
    try:
        t = db.query(Ticket).filter(Ticket.id == ticket_id).first()
        a = db.query(User).filter(User.id == assignee_id).first()
        # Assignment notifies the assigned staff member, plus the internal owners
        # (acarr@/jkahajas@) for visibility — minus whoever did the assigning.
        if t and a and a.email and a.email.lower() not in SYS_EMAILS:
            recips = [a.email]
            seen = {a.email.lower()}
            assigner = _author_email(db, by_user_id)
            for cc in STAFF_CC:
                if cc.lower() not in seen and cc.lower() not in SYS_EMAILS and cc.lower() != assigner:
                    seen.add(cc.lower())
                    recips.append(cc)
            text = _body(t, f"Ticket assigned to {a.full_name or a.email}.")
            mailer.send_email(_to(recips), f"[Assigned] {t.reference} · {_biz(t)} · {t.title}",
                              text, _body_html(text))
    except Exception as e:
        print(f"[notify] assignment failed: {e}", flush=True)
    finally:
        db.close()


def notify_customer_reply(ticket_id: int):
    if not _enabled():
        return
    db = SessionLocal()
    try:
        t = db.query(Ticket).filter(Ticket.id == ticket_id).first()
        if not t:
            return
        recips = []
        if t.assigned_to_id:
            a = db.query(User).filter(User.id == t.assigned_to_id).first()
            if a and a.email:
                recips = [a.email]
        if not recips:  # unassigned — let the whole team know a customer is waiting
            recips = _staff_emails(db)
        if recips:
            text = _body(t, "A customer replied on this ticket.")
            mailer.send_email(_to(recips), f"[Reply] {t.reference} · {_biz(t)} · {t.title}",
                              text, _body_html(text))
    except Exception as e:
        print(f"[notify] customer_reply failed: {e}", flush=True)
    finally:
        db.close()


# --- Participant + staff notifications on a public reply -------------------------
# Independent of the staff-broadcast hold (NOTIFY_ENABLED); this transactional
# channel is gated by its own switch, defaulting ON. Tickets whose reference starts
# with "X" (imported Xcitium history) are skipped so testing stays on new tickets.
AXUS_LOGO_URL = "https://service.axustechnologies.com/static/axus-logo.png"

# Plain-text version of the "don't reply — use the portal" notice shown to clients.
NO_REPLY_NOTICE_TEXT = (
    "PLEASE DO NOT REPLY TO THIS EMAIL. This mailbox (service@axustechnologies.com) is not "
    "monitored, so replies sent here won't reach our team or be added to your ticket. To reply "
    "to this ticket or contact us, use the Axus Service Desk portal:\n")


def _participants_enabled() -> bool:
    return os.getenv("PARTICIPANT_NOTIFY_ENABLED", "1") == "1" and mailer.is_configured()


def _portal_url() -> str:
    url = (os.getenv("PORTAL_URL") or "").strip()
    return url or "https://service.axustechnologies.com/portal"


# Standard closing used when a message isn't otherwise signed (e.g. the automatic
# ticket-received acknowledgement).
DEFAULT_SIGNOFF = "Thank you for choosing our services.\nAxus Service Team"


def _first_name(name):
    """First name only for greetings ('Dean Sucher' -> 'Dean'); 'there' if blank."""
    parts = (name or "").strip().split()
    return parts[0] if parts else "there"


def _participant_html(recipient_name, lead, block, t, link, note=None, signoff=None,
                      is_staff=False) -> str:
    import html as _h
    rn = _h.escape(_first_name(recipient_name))
    # Prominent "don't reply — use the portal" banner for CLIENT recipients. Clients keep
    # replying to these service@ notifications, and those replies aren't seen by the team or
    # added to the ticket — so make the redirect to the portal impossible to miss.
    notice_html = ""
    if not is_staff:
        portal = _h.escape(_portal_url(), quote=True)
        notice_html = (
            '<tr><td style="padding:16px 32px 0;">'
            '<div style="padding:12px 16px;background:#fff4ec;border:1px solid #f7c9a6;'
            'border-radius:8px;font-size:13px;line-height:1.55;color:#9a4a16;">'
            '<strong>Please don&rsquo;t reply to this email.</strong> This mailbox isn&rsquo;t '
            'monitored, so anything you send here won&rsquo;t reach our team or be added to your '
            f'ticket. To reply or contact us, use the <a href="{portal}" '
            'style="color:#d9501a;font-weight:600;">Axus Service Desk portal</a>.'
            '</div></td></tr>')
    ld = _h.escape(lead or "")
    ref = _h.escape(t.reference or "")
    title = _h.escape(t.title or "")
    msg = _h.escape((block or "").strip()).replace("\n", "<br>")
    block_box = (f'<div style="margin:10px 0 22px;padding:16px 18px;background:#f7f8fa;'
                 f'border-left:4px solid #f26722;border-radius:6px;font-size:15px;'
                 f'line-height:1.6;color:#1f2430;">{msg}</div>') if msg else ""
    note_txt = "You're receiving this because you're a participant on this ticket." if note is None else note
    note_html = (f'<p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#9aa1ac;">'
                 f'{_h.escape(note_txt)}</p>') if note_txt else ""
    lk = _h.escape(link or "", quote=True)
    desc = _h.escape((t.description or "").strip()).replace("\n", "<br>")
    desc_block = (f'<p style="margin:12px 0 2px;font-size:11px;color:#9aa1ac;letter-spacing:.5px;">DESCRIPTION</p>'
                  f'<div style="margin:0 0 2px;font-size:13.5px;line-height:1.5;color:#3a4150;">{desc}</div>'
                  ) if desc else ""
    btn = (f'<table role="presentation" cellpadding="0" cellspacing="0"><tr>'
           f'<td style="border-radius:8px;background:#f26722;">'
           f'<a href="{lk}" style="display:inline-block;padding:11px 24px;font-size:14px;'
           f'font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">View ticket</a>'
           f'</td></tr></table>') if lk else ""
    signoff_html = (f'<p style="margin:22px 0 0;font-size:14px;line-height:1.55;color:#3a4150;">'
                    f'{_h.escape(signoff).strip().replace(chr(10), "<br>")}</p>') if signoff else ""
    return f"""\
<!doctype html><html><body style="margin:0;padding:0;background:#ffffff;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;background:#ffffff;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#1f2430;">
  <tr><td style="padding:24px 32px 8px;"><img src="{AXUS_LOGO_URL}" alt="Axus Technologies" height="32" style="height:32px;display:block;border:0;" /></td></tr>
  {notice_html}
  <tr><td style="padding:0 32px;">
    <p style="margin:8px 0 2px;font-size:12px;color:#9aa1ac;letter-spacing:.4px;">TICKET {ref}</p>
    <h1 style="margin:2px 0 4px;font-size:20px;color:#1f2430;">{title}</h1>
    {desc_block}
    <p style="margin:16px 0 0;font-size:15px;line-height:1.55;color:#3a4150;">Hi {rn},</p>
    <p style="margin:8px 0 4px;font-size:15px;line-height:1.55;color:#3a4150;">{ld}</p>
    {block_box}
    {btn}
    {signoff_html}
    {note_html}
  </td></tr>
  <tr><td style="padding:24px 32px 28px;">
    <p style="margin:20px 0 0;padding-top:16px;border-top:1px solid #eef0f3;font-size:12px;line-height:1.5;color:#9aa1ac;">&#128233; This mailbox isn&rsquo;t monitored &mdash; please don&rsquo;t reply here. To reach us, sign in at <a href="{link}" style="color:#f26722;">service.axustechnologies.com</a> or click <strong>Service Login</strong> on <a href="https://axustechnologies.com" style="color:#f26722;">axustechnologies.com</a>.</p>
    <p style="margin:12px 0 0;font-size:12px;color:#9aa1ac;">Axus Technologies &middot; Simplifying IT</p>
  </td></tr>
</table>
</body></html>"""


def _author_display(db, author_id, author_name):
    """Name to show as the sender. Axus staff (admin/technician) are always shown
    as 'Axus Service Team' so customers never see individual staff names."""
    if author_id:
        u = db.query(User).filter(User.id == author_id).first()
        if u and _v(u.role) in ("admin", "technician"):
            return "Axus Service Team"
        if u and u.full_name:
            return u.full_name
    return author_name or "The Axus team"


def _notify_participants(ticket_id, author_id, author_name, subject_word, verb, block,
                         staff_to_inbox=False):
    """Email everyone on a ticket — reporter, added participants, and staff
    (assignee + creator) — except the author. `lead` is the sentence after the
    greeting; `block` is the highlighted content (reply text or change summary).

    When `staff_to_inbox` is True (case closures), the staff side is routed to the
    intake inbox (info@) only — the assigned staff member is NOT emailed individually.
    """
    if not _participants_enabled():
        return
    from app.models.ticket_watcher import TicketWatcher
    from app.models.contact import Contact
    db = SessionLocal()
    try:
        t = db.query(Ticket).filter(Ticket.id == ticket_id).first()
        if not t:
            return
        # (Go-live 2026-09-27: X- tickets are now promoted native tickets and DO
        # notify their participants; the old imported-history skip was removed.)
        lead = f"{_author_display(db, author_id, author_name)} {verb}"
        staff_url, portal_url = _ticket_url(), _portal_url()
        from app.models.client import Client
        hidden = {c.id for c in db.query(Client.id).filter(Client.company_name == "Dummy Business").all()}
        seen, recips = set(), []   # dedup by email; keep (name, email, is_staff, can_view)
        def add(u):
            if not u or not u.email:
                return
            em = u.email.lower()
            if em in seen or em in SYS_EMAILS or u.id == author_id or u.client_id in hidden:
                return
            is_staff = _v(u.role) in ("admin", "technician")
            # On a closure, staff are notified via the intake inbox only — skip
            # every individual staff member (assignee, creator, etc.).
            if staff_to_inbox and is_staff:
                return
            seen.add(em)
            # Only staff, and the client who OPENED the ticket, can open it — so only
            # they get a working "View ticket" link. Participants get email updates only.
            can_view = is_staff or u.id in (t.reporter_user_id, t.created_by_id)
            recips.append((u.full_name, u.email, is_staff, can_view))
        if t.reporter_user_id:
            add(db.query(User).filter(User.id == t.reporter_user_id).first())
        for u in (db.query(User).join(TicketWatcher, TicketWatcher.user_id == User.id)
                  .filter(TicketWatcher.ticket_id == ticket_id).all()):
            add(u)
        if t.assigned_to_id:
            add(db.query(User).filter(User.id == t.assigned_to_id).first())
        if t.created_by_id:
            add(db.query(User).filter(User.id == t.created_by_id).first())
        if t.contact_id:
            c = db.query(Contact).filter(Contact.id == t.contact_id).first()
            if c and c.email and c.email.lower() not in seen and c.email.lower() not in SYS_EMAILS:
                recips.append((getattr(c, "full_name", None), c.email, False, False))
        # Staff side: on a closure, always notify the intake inbox (info@) and never
        # the assignee. Otherwise the assigned tech (added above) gets it, and only an
        # UNASSIGNED ticket falls back to info@.
        if NEW_TICKET_INBOX and NEW_TICKET_INBOX.lower() not in seen and (
                staff_to_inbox or not t.assigned_to_id):
            recips.append((None, NEW_TICKET_INBOX, True, True))
        # Always CC the internal owners (acarr@/jkahajas@) on every event — including
        # updates on tickets assigned to a specific tech, and closures — except for the
        # person who performed this action. Added as staff (clean email + staff link).
        cc_author = _author_email(db, author_id)
        for cc in STAFF_CC:
            if cc.lower() in seen or cc.lower() in SYS_EMAILS or cc.lower() == cc_author:
                continue
            seen.add(cc.lower())
            recips.append((None, cc, True, True))
        subject = f"[{t.reference}] {subject_word} · {_biz(t)} · {t.title}"
        for name, email, is_staff, can_view in recips:
            if not is_staff and client_blocked(email):
                continue   # pre-production: client emails suppressed unless allow-listed
            link = ("" if not can_view else (staff_url if is_staff else portal_url))
            text = (("" if is_staff else NO_REPLY_NOTICE_TEXT + portal_url + "\n\n")
                    + f"Ticket {t.reference} — {t.title}\n"
                    + (f"\nDescription:\n{(t.description or '').strip()}\n" if (t.description or '').strip() else "")
                    + f"\nHi {_first_name(name)},\n\n{lead}\n\n{(block or '').strip()}\n\n"
                    + (f"View it: {link}\n" if link else "")
                    + "\nYou're receiving this because you're a participant on this ticket.\n")
            html = _participant_html(name, lead, block, t, link, is_staff=is_staff)
            # transactional: always to the real participant (never the soft-launch redirect)
            mailer.send_email([email], subject, text, html)
    except Exception as e:
        print(f"[notify] participants ({subject_word}) failed: {e}", flush=True)
    finally:
        db.close()


def notify_participants_reply(ticket_id: int, body: str, author_id=None, author_name=None):
    """Notify everyone on a ticket of a new public reply."""
    _notify_participants(ticket_id, author_id, author_name, "New reply", "added a new reply:", body)


def notify_participants_update(ticket_id: int, summary: str, author_id=None, author_name=None):
    """Notify everyone on a ticket that it was updated (status/priority/etc.)."""
    _notify_participants(ticket_id, author_id, author_name, "Updated", "updated this ticket:", summary)


def notify_participants_closed(ticket_id: int, body: str = "", author_id=None, author_name=None):
    """Single combined 'closed' notification for participants + staff. If a final
    reply accompanied the closure, its text is included in the SAME email (so the
    last update and the close notice are never two separate messages). Staff are
    notified via the intake inbox (info@), never the assignee individually."""
    body = (body or "").strip()
    if body:
        verb = "posted a final reply and closed this case:"
        block = body
    else:
        verb = "closed this case."
        block = ""
    _notify_participants(ticket_id, author_id, author_name, "Case closed", verb, block,
                         staff_to_inbox=True)


def notify_participant_added(ticket_id: int, user_id: int, by_user_id=None):
    """Email someone who was just added to a ticket (Ticket Users / portal participants)
    so they know they're on it. Only the added person is emailed; skipped when they
    added themselves. Same gates as other participant emails (PARTICIPANT_NOTIFY_ENABLED,
    CLIENT_NOTIFY_ALLOW, hidden Dummy Business, system accounts)."""
    if not _participants_enabled() or not user_id or user_id == by_user_id:
        return
    db = SessionLocal()
    try:
        t = db.query(Ticket).filter(Ticket.id == ticket_id).first()
        u = db.query(User).filter(User.id == user_id).first()
        if not t or not u or not u.email:
            return
        em = u.email.lower()
        if em in SYS_EMAILS:
            return
        from app.models.client import Client
        hidden = {c.id for c in db.query(Client.id).filter(Client.company_name == "Dummy Business").all()}
        if u.client_id in hidden:
            return
        is_staff = _v(u.role) in ("admin", "technician")
        if not is_staff and client_blocked(em):
            return   # pre-production: client emails suppressed unless allow-listed
        lead = f"{_author_display(db, by_user_id, None)} added you to this ticket."
        block = ("You'll receive an email whenever there's a new reply or update on it.")
        # staff open it in the console; added client participants get email updates only
        link = _ticket_url() if is_staff else ""
        subject = f"[{t.reference}] You've been added · {_biz(t)} · {t.title}"
        text = (("" if is_staff else NO_REPLY_NOTICE_TEXT + _portal_url() + "\n\n")
                + f"Ticket {t.reference} — {t.title}\n"
                + (f"\nDescription:\n{(t.description or '').strip()}\n" if (t.description or '').strip() else "")
                + f"\nHi {_first_name(u.full_name)},\n\n{lead}\n\n{block}\n\n"
                + (f"View it: {link}\n" if link else "")
                + "\nYou're receiving this because you were added to this ticket.\n")
        html = _participant_html(u.full_name, lead, block, t, link, is_staff=is_staff,
                                 note="You're receiving this because you were added to this ticket.")
        mailer.send_email([u.email], subject, text, html)
    except Exception as e:
        print(f"[notify] participant_added failed: {e}", flush=True)
    finally:
        db.close()


TICKET_RECEIVED_MSG = ("Thank you for initiating a case with Axus Technologies. Our team will "
                       "promptly review the case and provide you with a timely response.")
# Used instead when an Axus staff member opened the case on the client's behalf: the
# client didn't initiate it, so don't thank them for doing so.
TICKET_OPENED_FOR_YOU_MSG = ("Axus Technologies has opened a case for you. The details are above, "
                             "and we will keep you updated on this case.")


def notify_ticket_received(ticket_id: int):
    """Email the client reporter a branded acknowledgement: 'received' when they opened the
    case themselves, 'opened for you' when Axus staff opened it on their behalf."""
    if not _participants_enabled():
        return
    db = SessionLocal()
    try:
        t = db.query(Ticket).filter(Ticket.id == ticket_id).first()
        if not t:
            return
        u = db.query(User).filter(User.id == t.reporter_user_id).first() if t.reporter_user_id else None
        if not u or not u.email or _v(u.role) in ("admin", "technician"):
            return  # only client reporters get the acknowledgement
        if client_blocked(u.email):
            return  # pre-production guard
        creator = db.query(User).filter(User.id == t.created_by_id).first() if t.created_by_id else None
        staff_opened = bool(creator and creator.id != u.id and _v(creator.role) in ("admin", "technician"))
        msg = TICKET_OPENED_FOR_YOU_MSG if staff_opened else TICKET_RECEIVED_MSG
        word = "Case opened" if staff_opened else "Ticket received"
        link = _portal_url()
        subject = f"[{t.reference}] {word} · {_biz(t)} · {t.title}"
        text = (NO_REPLY_NOTICE_TEXT + link + "\n\n"
                + f"Ticket {t.reference} — {t.title}\n"
                + (f"\nDescription:\n{(t.description or '').strip()}\n" if (t.description or '').strip() else "")
                + f"\nHi {_first_name(u.full_name)},\n\n{msg}\n"
                + (f"\nView it: {link}\n" if link else "")
                + f"\n{DEFAULT_SIGNOFF}\n")
        html = _participant_html(u.full_name, msg, "", t, link, note="", signoff=DEFAULT_SIGNOFF)
        mailer.send_email([u.email], subject, text, html)
    except Exception as e:
        print(f"[notify] ticket_received failed: {e}", flush=True)
    finally:
        db.close()
