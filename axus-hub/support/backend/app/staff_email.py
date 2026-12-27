"""Staff email -> ticket, for a short allowlist of Axus staff only (Andy 12/27).

Everything else that arrives at service@ still gets the portal auto-reply; clients can
NOT open or update tickets by email. Called from auto_reply.process_once for unread
service@ mail whose sender is on STAFF_EMAIL_SENDERS.

Who counts: the From address is on the allowlist AND Exchange stamped the message
X-MS-Exchange-Organization-AuthAs: Internal (sent by a signed-in mailbox of our tenant).
Mail from outside is stamped Anonymous, so a forged "From: acarr@" is refused.

What it does:
  * No ticket number in the subject -> NEW ticket. Business from a subject prefix
    ("PCHG: Printer down" or "[PCHG] Printer down"); unknown/missing -> Axus Technologies.
    Created by + assigned to the sender, origin axus_tech, no client reporter, so no
    client is emailed. Staff get the usual new-ticket notice.
  * Ticket number in the subject (T-123456 / C-… / P-…, e.g. replying to a Service Desk
    email) -> UPDATE: the body (quoted history cut off) is added as an INTERNAL note.
    First-line keywords:  #public  -> public reply (emails the client like the console)
                          #close   -> close the ticket (assigns the sender if unassigned)
  * The sender gets a short confirmation from service@ with the ticket number, so a
    reply to it updates the same ticket.
"""
import os
import re
from datetime import datetime, timezone

from app import graph, mailer

ALLOWED = {a.strip().lower() for a in os.getenv(
    "STAFF_EMAIL_SENDERS", "acarr@axustechnologies.com,jkahajas@axustechnologies.com").split(",") if a.strip()}
DEFAULT_BUSINESS = "Axus Technologies"
PORTAL = os.getenv("PORTAL_URL", "https://service.axustechnologies.com").rstrip("/")

REF_RE = re.compile(r"\b([TCP]-\d{4,})\b", re.I)
# Business prefix: "[PCHG] title" or "PCHG: title" (prefix up to 40 chars, no colon inside).
PREFIX_RE = re.compile(r"^\s*(?:\[([^\]]{2,40})\]|([^:\[\]]{2,40}):)\s*(.+)$")
# Reply/forward markers stacked at the front of a subject.
RE_FW = re.compile(r"^\s*((re|fw|fwd)\s*:\s*)+", re.I)
# Where the quoted history of a reply starts (Outlook, Gmail, mobile).
QUOTE_RE = re.compile(
    r"^\s*(-{2,}\s*Original Message\s*-{2,}|_{10,}|From:\s.+|On .+ wrote:|Sent from my \w+)", re.I | re.M)

# Short names staff use -> exact business name in the Service Desk.
ALIASES = {
    "arms": "Alabama Regional Medical Services",
    "chnwf": "Community Health Northwest Florida",
    "camillus": "Cammillus Health Concern",
    "hcn": "Health Choice Network", "jtchs": "Health Choice Network",
    "gtvdds": "Gretel Viera DDS",
    "chcp": "Evara Health", "evara": "Evara Health",
    "eso": "Elite Spine & Orthopedics", "elite": "Elite Spine & Orthopedics",
    "teledent": "Tele-Dent",
    "src": "SR Companies",
    "nexgen": "Nexgen Constructors",
    "obfh": "Orange Blossom Family Health",
    "fchc": "Family Care Health Centers",
    "tfhc": "Tampa Family Health Centers",
    "beacon": "Beacon Vet", "beaer": "Beacon Vet",
    "axus": "Axus Technologies",
}
_STOP = {"of", "and", "&", "the", "inc", "inc."}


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


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def match_business(token: str, names: list[str]) -> str | None:
    """Business name for a subject prefix: alias, code in parentheses, acronym, exact or
    leading-word match. None when nothing fits (caller falls back to Axus Technologies)."""
    t = _norm(token)
    if not t:
        return None
    if t in ALIASES and ALIASES[t] in names:
        return ALIASES[t]
    for n in names:
        code = re.search(r"\(([^)]+)\)", n)
        if code and _norm(code.group(1)) == t:
            return n
        if _norm(n) == t or _norm(re.sub(r"\s*\([^)]*\)", "", n)) == t:
            return n
        words = [w for w in re.findall(r"[A-Za-z0-9&.]+", re.sub(r"\([^)]*\)", "", n)) if w.lower() not in _STOP]
        if len(words) >= 2 and "".join(w[0] for w in words).lower() == t:
            return n
    for n in names:
        first = _norm(n.split()[0]) if n.split() else ""
        if len(t) >= 4 and first.startswith(t):
            return n
    return None


def parse_new(subject: str, names: list[str]) -> tuple[str, str, bool]:
    """(business, title, matched) for a new-ticket email."""
    s = clean_subject(subject) or "(no subject)"
    m = PREFIX_RE.match(s)
    if m:
        token = m.group(1) or m.group(2)
        biz = match_business(token, names)
        if biz:
            return biz, m.group(3).strip()[:200], True
    return DEFAULT_BUSINESS, s[:200], False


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
    from app.models.client import Client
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
            if not text and not close:
                _confirm(sender, f"[{t.reference}] {t.title}", ["Your email had no text after removing the quoted history. Nothing was changed."])
                return "empty"
            if text:
                db.add(TicketComment(ticket_id=t.id, author_id=user.id, body=text, is_internal=not public))
                db.add(TicketActivity(ticket_id=t.id, user_id=user.id, action="comment_added",
                                      detail=("Public reply added" if public else "Internal note added") + " by email"))
            closed = False
            if close and t.status != TicketStatus.closed:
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
            _confirm(sender, f"[{t.reference}] {t.title}", [w for w in what if w])
            print(f"[staff-email] {sender} updated {t.reference} public={bool(public_body)} closed={closed}", flush=True)
            return "update"

        names = [n for (n,) in db.query(Client.company_name).filter(Client.is_active.is_(True)).all()]
        biz, title, matched = parse_new(subject, names)
        client = db.query(Client).filter(Client.company_name == biz).first()
        text = strip_quoted(body) or "(no description)"
        t = Ticket(title=title, description=text, client_id=client.id, created_by_id=user.id,
                   assigned_to_id=user.id, board_id=default_board_id(db),
                   ticket_type=TicketType.standard, origin="axus_tech",
                   email_conversation_id=msg.get("conversationId"))
        db.add(t)
        t.reference = generate_ticket_reference(db)
        db.flush()
        db.add(TicketActivity(ticket_id=t.id, user_id=user.id, action="created", detail=f"Ticket created by email: {t.title}"))
        db.commit()
        notify.notify_new_ticket(t.id, user.id)
        lines = [f"Created {t.reference} for {biz}, assigned to you.",
                 "Reply to this email to add an internal note. Start the reply with #public to send it to the client, or #close to close the ticket."]
        if not matched:
            lines.insert(1, f'No business was recognized in the subject, so it was filed under {DEFAULT_BUSINESS}. '
                            'Start the subject with the business, like "PCHG: Printer down", to file it there.')
        _confirm(sender, f"[{t.reference}] {t.title}", lines)
        print(f"[staff-email] {sender} created {t.reference} ({biz})", flush=True)
        return "new"
    finally:
        db.close()
