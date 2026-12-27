"""Staff email -> ticket, for a short allowlist of Axus staff only (Andy 12/27).

Everything else that arrives at service@ still gets the portal auto-reply; clients can
NOT open or update tickets by email. Called from auto_reply.process_once for unread
service@ mail whose sender is on STAFF_EMAIL_SENDERS.

Who counts: the From address is on the allowlist AND Exchange stamped the message
X-MS-Exchange-Organization-AuthAs: Internal (sent by a signed-in mailbox of our tenant).
Mail from outside is stamped Anonymous, so a forged "From: acarr@" is refused.

What it does:
  * No ticket number in the subject -> NEW ticket, saved as a DRAFT with no business
    (never guessed). Staff assign the business in the console, which moves it to Open.
    Title = the email's subject (only RE:/FW: removed); description = the email's text,
    including the original message when it was forwarded. Created by + assigned to the
    sender, origin axus_tech, no client reporter, so no client is emailed. Staff get the
    usual new-ticket notice.
  * Ticket number in the subject (T-123456 / C-… / P-…, e.g. replying to a Service Desk
    email) -> UPDATE: the body (quoted history cut off) is added as an INTERNAL note.
    First-line keywords:  #public  -> public reply (emails the client like the console)
                          #close   -> close the ticket (assigns the sender if unassigned);
                                      a Draft needs its business first
  * The sender gets a short confirmation from service@ with the ticket number, so a
    reply to it updates the same ticket.
"""
import os
import re
from datetime import datetime, timezone

from app import graph, mailer

ALLOWED = {a.strip().lower() for a in os.getenv(
    "STAFF_EMAIL_SENDERS", "acarr@axustechnologies.com,jkahajas@axustechnologies.com").split(",") if a.strip()}
PORTAL = os.getenv("PORTAL_URL", "https://service.axustechnologies.com").rstrip("/")

REF_RE = re.compile(r"\b([TCP]-\d{4,})\b", re.I)
# Reply/forward markers stacked at the front of a subject.
RE_FW = re.compile(r"^\s*((re|fw|fwd)\s*:\s*)+", re.I)
# Where the quoted history of a reply starts (Outlook, Gmail, mobile).
QUOTE_RE = re.compile(
    r"^\s*(-{2,}\s*Original Message\s*-{2,}|_{10,}|From:\s.+|On .+ wrote:|Sent from my \w+)", re.I | re.M)

# Outlook's text version of a message shows inline pictures as "[cid:image001.png@01D...]".
CID_RE = re.compile(r"\[cid:[^\]\n]*\]", re.I)


def is_staff_sender(addr: str) -> bool:
    return (addr or "").strip().lower() in ALLOWED


def authenticated_internal(message_id: str) -> bool:
    """True only if Exchange marked the message as sent from inside our tenant."""
    import httpx
    r = httpx.get(f"{graph.GRAPH}/users/{graph.MAILBOX}/messages/{message_id}?$select=internetMessageHeaders",
                  headers=graph._headers(), timeout=20)
    r.raise_for_status()
    for h in r.json().get("internetMessageHeaders") or []:
        if h.get("name", "").lower() == "x-ms-exchange-organization-authas":
            return h.get("value", "").strip().lower() == "internal"
    return False


def clean_subject(subject: str) -> str:
    return RE_FW.sub("", subject or "").strip()


def strip_quoted(body: str) -> str:
    """Only what the sender wrote: cut at the first quoted-history marker."""
    body = (body or "").replace("\r\n", "\n")
    m = QUOTE_RE.search(body)
    if m:
        body = body[: m.start()]
    return re.sub(r"\n{3,}", "\n\n", body).strip()


def original_text(body: str, sender_name: str = "") -> str:
    """Description for a new ticket: the whole email, including a forwarded original.
    Only picture placeholders, extra blank lines and the sender's own signature (from the
    line that is just their name, down to the forwarded message or the end) are removed."""
    text = CID_RE.sub("", (body or "").replace("\r\n", "\n").replace("\xa0", " "))
    m = QUOTE_RE.search(text)
    own, original = (text[: m.start()], text[m.start():]) if m else (text, "")
    if sender_name:
        sig = re.search(rf"^[ \t]*{re.escape(sender_name)}[ \t]*$", own, re.I | re.M)
        if sig:
            own = own[: sig.start()]
    text = f"{own.strip()}\n\n{original.strip()}"
    text = re.sub(r"[ \t]+$", "", text, flags=re.M)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def parse_update(body: str) -> tuple[str, bool, bool]:
    """(text, public, close) from a reply body; keywords on the first lines are removed."""
    text = strip_quoted(body)
    public = close = False
    lines = text.split("\n")
    while lines and re.fullmatch(r"\s*(#public|#close|#public\s+#close|#close\s+#public)\s*", lines[0], re.I):
        public |= "#public" in lines[0].lower()
        close |= "#close" in lines[0].lower()
        lines.pop(0)
    text = "\n".join(lines).strip()
    # keywords may also sit at the very start of the first line: "#close Fixed by reboot"
    while True:
        m = re.match(r"^\s*#(public|close)\b\s*", text, re.I)
        if not m:
            break
        public |= m.group(1).lower() == "public"
        close |= m.group(1).lower() == "close"
        text = text[m.end():]
    return text.strip(), public, close


def _confirm(to: str, subject: str, lines: list[str]):
    mailer.send_email([to], subject, "\n".join(lines + ["", f"{PORTAL}/staff", "-- Axus Service Desk (staff email)"]))


def handle(msg: dict) -> str:
    """Create or update a ticket from one allowlisted, authenticated staff email."""
    from app.database import SessionLocal
    from app.models.ticket import Ticket, TicketComment, TicketActivity, TicketType, TicketStatus
    from app.models.user import User
    from app.models.board import default_board_id
    from app.routers.tickets import generate_ticket_reference
    from app import notify

    sender = (((msg.get("from") or {}).get("emailAddress") or {}).get("address") or "").strip().lower()
    subject = msg.get("subject") or ""
    body = ((msg.get("body") or {}).get("content")) or msg.get("bodyPreview") or ""
    db = SessionLocal()
    try:
        user = db.query(User).filter(User.email.ilike(sender)).first()
        if not user:
            _confirm(sender, f"Not processed: {clean_subject(subject)[:120]}",
                     ["Your email to service@ was not processed: no Service Desk staff account uses this address."])
            return "no-user"

        ref = REF_RE.search(subject or "")
        if ref:
            t = db.query(Ticket).filter(Ticket.reference == ref.group(1).upper(), Ticket.archived_at.is_(None)).first()
            if not t:
                _confirm(sender, f"Not processed: {clean_subject(subject)[:120]}",
                         [f"{ref.group(1).upper()} was not found (or is archived). Nothing was changed."])
                return "ref-missing"
            text, public, close = parse_update(body)
            if t.status == TicketStatus.draft:
                public = False   # no business yet, so there is no client to reply to
            if not text and not close:
                _confirm(sender, f"[{t.reference}] {t.title}", ["Your email had no text after removing the quoted history. Nothing was changed."])
                return "empty"
            if text:
                db.add(TicketComment(ticket_id=t.id, author_id=user.id, body=text, is_internal=not public))
                db.add(TicketActivity(ticket_id=t.id, user_id=user.id, action="comment_added",
                                      detail=("Public reply added" if public else "Internal note added") + " by email"))
            closed = False
            draft_close = close and t.status == TicketStatus.draft
            if close and not draft_close and t.status != TicketStatus.closed:
                if not t.assigned_to_id:
                    t.assigned_to_id = user.id
                t.status = TicketStatus.closed
                t.closed_at = t.closed_at or datetime.utcnow()
                db.add(TicketActivity(ticket_id=t.id, user_id=user.id, action="status_changed", detail="Closed by staff email"))
                closed = True
            if (text and public) or closed:
                t.updated_at = datetime.now(timezone.utc)
            db.commit()
            public_body = text if (text and public) else ""
            if closed:
                notify.notify_participants_closed(t.id, public_body, user.id, user.full_name)
            elif public_body:
                notify.notify_participants_reply(t.id, public_body, user.id, user.full_name)
            what = ["Public reply added (the client was emailed)." if public_body else
                    ("Internal note added (not visible to the client)." if text else "")]
            if closed:
                what.append("Ticket closed.")
            if draft_close:
                what.append("NOT closed: this ticket is still a Draft. Assign a business to it first.")
            _confirm(sender, f"[{t.reference}] {t.title}", [w for w in what if w])
            print(f"[staff-email] {sender} updated {t.reference} public={bool(public_body)} closed={closed}", flush=True)
            return "update"

        title = clean_subject(subject) or "(no subject)"
        text = original_text(body, user.full_name) or "(no description)"
        t = Ticket(title=title, description=text, client_id=None, status=TicketStatus.draft, created_by_id=user.id,
                   assigned_to_id=user.id, board_id=default_board_id(db),
                   ticket_type=TicketType.standard, origin="axus_tech",
                   email_conversation_id=msg.get("conversationId"))
        db.add(t)
        t.reference = generate_ticket_reference(db)
        db.flush()
        db.add(TicketActivity(ticket_id=t.id, user_id=user.id, action="created", detail=f"Ticket created by email: {t.title}"))
        db.commit()
        notify.notify_new_ticket(t.id, user.id)
        lines = [f"Created {t.reference} as a Draft, assigned to you.",
                 "Assign a business to it in the Service Desk (Tickets > Drafts) and it moves to Open.",
                 "Reply to this email to add an internal note."]
        _confirm(sender, f"[{t.reference}] {t.title}", lines)
        print(f"[staff-email] {sender} created {t.reference} (draft)", flush=True)
        return "new"
    finally:
        db.close()
