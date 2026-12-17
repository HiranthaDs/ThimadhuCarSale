import base64
import json
import logging
import re
import uuid
from datetime import datetime, timezone
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile, status
from sqlalchemy.orm import Session, defer
from sqlalchemy import select, func
from starlette.concurrency import run_in_threadpool
from core.config import get_settings

from auth.dependencies import require_owner, require_permission
from auth.model import User
from core.database import get_db
from reports.model import REPORT_STATUSES, STATUS_CHECKED, STATUS_PENDING, InspectionReport, InspectionReportFormSchema, InspectionDraft, InspectionDraftHistory
from reports.schema import InspectionReportDetail, InspectionReportOut, InspectionReportStatusUpdate, InspectionReportUpdate
from reports.service import LEGACY_COPY_SUFFIX, ReportService, approval_permission, is_scan2
from reports.repository import ReportRepository
from permissions.service import PermissionService
from reports.schema import InspectionReportPair, ReportAttachmentRefs, ReportAttachmentUpload, ReportPdfImages
from reports.service import _offload_form_data, _collect_urls
from core.r2_client import put_inspection_draft, get_inspection_draft, put_inspection_draft_snapshot, get_inspection_draft_snapshot, private_values, canonical_url, get_form_attachment_image
from reports.service import _verified_attachment

router = APIRouter(prefix="/reports", tags=["reports"])
logger = logging.getLogger(__name__)

can_read = require_permission("reports.view", "reports2.view")
can_write = require_permission("reports.create", "reports2.create")
can_read_history = require_permission("reports.create", "reports.review", "reports2.create", "reports.upload", "reports2.view")
can_read_form = require_permission("reports.view", "reports2.view", "reports.create", "reports2.create", "reports.form.edit")
can_edit_form = require_permission("reports.form.edit")


def _draft_id(value: str) -> str:
    if not re.fullmatch(r"(?:new|paused:[0-9a-f-]{36}|report:[0-9a-f-]{36})", value):
        raise HTTPException(400, "Invalid inspection draft identifier.")
    return value


def _draft_time(value: datetime) -> str:
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()


def _record_draft_history(db: Session, user_id, draft_id: str, content: bytes, *, event: str,
                          report_id=None, registration_number=None, scan_number=1,
                          source_history_id=None):
    snapshot_id = uuid.uuid4()
    key = put_inspection_draft_snapshot(user_id, snapshot_id, content) if event != "saved" else None
    entry = InspectionDraftHistory(id=snapshot_id, user_id=user_id, draft_id=draft_id,
                                   report_id=report_id, registration_number=registration_number,
                                   scan_number=scan_number, event=event, storage_key=key,
                                   source_history_id=source_history_id)
    db.add(entry)
    return entry


def _archive_report_without_draft(db: Session, user: User, report):
    if db.scalar(select(InspectionDraftHistory.id).where(
        InspectionDraftHistory.report_id == report.id,
        InspectionDraftHistory.event == "completed")):
        return
    db.add(InspectionDraftHistory(user_id=user.id, draft_id=f"report:{report.id}",
                                  report_id=report.id,
                                  registration_number=(report.registration_number or report.file_name or "")[:60],
                                  scan_number=2 if is_scan2(report.registration_number) else 1,
                                  event="completed", storage_key=None))
    db.commit()


@router.get("/draft-history/all")
def list_all_draft_history(limit: int = Query(default=50, ge=1, le=200),
                           offset: int = Query(default=0, ge=0, le=100000),
                           db: Session = Depends(get_db), current_user: User = Depends(require_owner)):
    rows = db.execute(select(InspectionDraftHistory, User.full_name)
                      .join(User, User.id == InspectionDraftHistory.user_id)
                      .order_by(InspectionDraftHistory.created_at.desc(), InspectionDraftHistory.id.desc())
                      .limit(limit).offset(offset)).all()
    return [{"id": str(row.id), "userName": full_name, "draftId": row.draft_id,
             "registrationNumber": row.registration_number, "event": row.event,
             "savedAt": _draft_time(row.created_at)} for row, full_name in rows]


@router.get("/draft-history")
def list_draft_history(request: Request,
                       event: str | None = Query(default=None, pattern="^(saved|moved|removed|completed|restored|archived)$"),
                       all_users: bool = Query(default=False),
                       limit: int = Query(default=100, ge=1, le=200),
                       offset: int = Query(default=0, ge=0, le=100000),
                       db: Session = Depends(get_db), current_user: User = Depends(can_read_history)):
    if all_users and current_user.role.value != "owner":
        raise HTTPException(403, "Only the owner can view all archived inspections.")
    stmt = select(InspectionDraftHistory)
    if not all_users:
        stmt = stmt.where(InspectionDraftHistory.user_id == current_user.id)
    if event == "archived":
        stmt = stmt.where(InspectionDraftHistory.event.in_(("removed", "completed")))
    elif event:
        stmt = stmt.where(InspectionDraftHistory.event == event)
    rows = db.scalars(stmt.order_by(InspectionDraftHistory.created_at.desc(), InspectionDraftHistory.id.desc())
                      .limit(limit).offset(offset)).all()
    restored_ids = set(db.scalars(select(InspectionDraftHistory.source_history_id).where(
        InspectionDraftHistory.source_history_id.in_([row.id for row in rows])))) if rows else set()
    users = {user.id: user.full_name for user in db.scalars(select(User).where(
        User.id.in_({row.user_id for row in rows})))} if rows else {}
    report_ids = {row.report_id for row in rows if row.event == "completed" and row.report_id}
    reports = {report.id: report for report in db.scalars(select(InspectionReport)
        .options(defer(InspectionReport.form_data)).where(
        InspectionReport.id.in_(report_ids)))} if report_ids else {}
    permissions = request.state.permissions
    def can_delete(report):
        if not report:
            return False
        if is_scan2(report.registration_number) and report.file_name:
            return _can_delete_uploaded_scan2(report, request)
        return "reports.review" in permissions or ("reports.create" in permissions
            and report.status == STATUS_PENDING and report.created_by == current_user.id)
    return [{"id": str(row.id), "draftId": row.draft_id, "event": row.event,
             "userName": users.get(row.user_id), "canRestore": row.user_id == current_user.id
                 and row.event == "removed" and row.id not in restored_ids
                 and bool({"reports.create", "reports2.create"} & permissions),
             "reportId": str(row.report_id) if row.report_id else None,
             "registrationNumber": row.registration_number, "scanNumber": row.scan_number,
             "savedAt": _draft_time(row.created_at), "restored": row.id in restored_ids,
             "reportExists": row.report_id in reports if row.event == "completed" else None,
             "canDeleteReport": can_delete(reports.get(row.report_id)) if row.event == "completed" else False}
            for row in rows]


@router.get("/draft-history/{history_id}")
def get_draft_history(history_id: uuid.UUID, db: Session = Depends(get_db),
                      current_user: User = Depends(can_write)):
    entry = db.get(InspectionDraftHistory, history_id)
    if not entry or entry.user_id != current_user.id:
        raise HTTPException(404, "Inspection draft history not found.")
    if not entry.storage_key:
        raise HTTPException(409, "This save event has no separate snapshot.")
    value = json.loads(get_inspection_draft_snapshot(current_user.id, entry.storage_key))
    return {"id": str(entry.id), "draftId": entry.draft_id, "event": entry.event,
            "reportId": str(entry.report_id) if entry.report_id else None,
            "savedAt": _draft_time(entry.created_at), "data": private_values(value["data"]),
            "sections": value["sections"]}


@router.post("/draft-history/{history_id}/restore")
def restore_draft_history(history_id: uuid.UUID, db: Session = Depends(get_db),
                          current_user: User = Depends(can_write)):
    entry = db.get(InspectionDraftHistory, history_id)
    if not entry or entry.user_id != current_user.id:
        raise HTTPException(404, "Inspection draft history not found.")
    if entry.event != "removed":
        raise HTTPException(409, "Only removed inspections can be restored here.")
    if not entry.storage_key:
        raise HTTPException(409, "This inspection has no saved snapshot.")
    if db.scalar(select(InspectionDraftHistory.id).where(
        InspectionDraftHistory.user_id == current_user.id,
        InspectionDraftHistory.source_history_id == entry.id)):
        raise HTTPException(409, "This inspection has already been restored.")
    db.scalar(select(User).where(User.id == current_user.id).with_for_update().execution_options(populate_existing=True))
    count = db.scalar(select(func.count()).select_from(InspectionDraft).where(InspectionDraft.user_id == current_user.id))
    if count >= 10:
        raise HTTPException(409, "You can keep up to 10 inspections in progress. Finish or remove one first.")
    content = get_inspection_draft_snapshot(current_user.id, entry.storage_key)
    value = json.loads(content)
    if not isinstance(value.get("data"), dict) or not isinstance(value.get("sections"), list):
        raise HTTPException(409, "The saved draft snapshot is invalid.")
    restored_report_id = None
    if entry.report_id:
        report = db.get(InspectionReport, entry.report_id)
        if report and report.status != STATUS_CHECKED:
            try:
                ReportService(db, current_user).require_editor(report, current_user)
                restored_report_id = report.id
            except HTTPException:
                pass
    draft_id = f"paused:{uuid.uuid4()}"
    now = datetime.now(timezone.utc)
    row = InspectionDraft(id=draft_id, user_id=current_user.id, report_id=restored_report_id,
                          registration_number=entry.registration_number,
                          scan_number=entry.scan_number, updated_at=now)
    db.add(row)
    _record_draft_history(db, current_user.id, draft_id, content, event="restored",
                          report_id=restored_report_id, registration_number=row.registration_number,
                          scan_number=row.scan_number,
                          source_history_id=entry.id)
    put_inspection_draft(current_user.id, draft_id, content)
    db.commit()
    return {"id": draft_id, "reportId": str(restored_report_id) if restored_report_id else None,
            "registrationNumber": row.registration_number,
            "scanNumber": row.scan_number, "savedAt": _draft_time(now)}


@router.get("/drafts")
def list_drafts(db: Session = Depends(get_db), current_user: User = Depends(can_write)):
    rows = db.scalars(select(InspectionDraft).where(InspectionDraft.user_id == current_user.id)
                      .order_by(InspectionDraft.updated_at.desc())).all()
    return [{"id": row.id, "reportId": str(row.report_id) if row.report_id else None,
             "registrationNumber": row.registration_number, "scanNumber": row.scan_number,
             "savedAt": _draft_time(row.updated_at)} for row in rows]


@router.get("/drafts/{draft_id}")
def get_draft(draft_id: str, db: Session = Depends(get_db), current_user: User = Depends(can_write)):
    draft_id = _draft_id(draft_id)
    row = db.get(InspectionDraft, (draft_id, current_user.id))
    if not row:
        raise HTTPException(404, "Inspection draft not found.")
    value = json.loads(get_inspection_draft(current_user.id, draft_id))
    return {"id": draft_id, "data": private_values(value["data"]), "sections": value["sections"],
            "reportId": str(row.report_id) if row.report_id else None, "savedAt": _draft_time(row.updated_at)}


@router.put("/drafts/{draft_id}")
def save_draft(draft_id: str, payload: dict, db: Session = Depends(get_db), current_user: User = Depends(can_write)):
    draft_id = _draft_id(draft_id)
    if not isinstance(payload.get("data"), dict) or not isinstance(payload.get("sections"), list):
        raise HTTPException(400, "Inspection answers and sections are required.")
    source_id = _draft_id(payload["sourceId"]) if payload.get("sourceId") else None
    try:
        report_id = uuid.UUID(payload["reportId"]) if payload.get("reportId") else None
    except (ValueError, TypeError):
        raise HTTPException(400, "Invalid report identifier.")
    if report_id:
        report = _get_report_or_404(ReportService(db, current_user), report_id)
        ReportService(db, current_user).require_editor(report, current_user)
        if report.status == STATUS_CHECKED:
            raise HTTPException(403, "Approved reports cannot be edited.")
    db.scalar(select(User).where(User.id == current_user.id).with_for_update().execution_options(populate_existing=True))
    row = db.get(InspectionDraft, (draft_id, current_user.id))
    source = db.get(InspectionDraft, (source_id, current_user.id)) if source_id and source_id != draft_id else None
    if source and source.report_id != report_id:
        raise HTTPException(409, "The source draft belongs to another report.")
    count = db.scalar(select(func.count()).select_from(InspectionDraft).where(InspectionDraft.user_id == current_user.id))
    if not row and count - (1 if source else 0) >= 10:
        raise HTTPException(409, "You can keep up to 10 inspections in progress. Finish or remove one first.")
    if row and row.report_id != report_id:
        raise HTTPException(409, "This draft belongs to another report.")
    allowed = set()
    for old in (row, source):
        if old:
            _collect_urls(json.loads(get_inspection_draft(current_user.id, old.id))["data"], allowed)
    if report_id:
        _collect_urls(report.form_data, allowed)
    data = _offload_form_data(payload["data"], allowed, user_id=current_user.id)
    content = json.dumps({"data": data, "sections": payload["sections"]}).encode()
    if len(content) > 16 * 1024 * 1024:
        raise HTTPException(413, "Inspection answers are too large.")
    if not row:
        row = InspectionDraft(id=draft_id, user_id=current_user.id)
        db.add(row)
    row.report_id = report_id
    row.registration_number = str(data.get("registrationNumber") or "")[:60]
    row.scan_number = 2 if data.get("scanNumber") == 2 else 1
    row.updated_at = datetime.now(timezone.utc)
    _record_draft_history(db, current_user.id, draft_id, content, event="saved",
                          report_id=report_id, registration_number=row.registration_number,
                          scan_number=row.scan_number)
    put_inspection_draft(current_user.id, draft_id, content)
    if source:
        source_content = get_inspection_draft(current_user.id, source.id)
        _record_draft_history(db, current_user.id, source.id, source_content, event="moved",
                              report_id=source.report_id, registration_number=source.registration_number,
                              scan_number=source.scan_number)
        db.delete(source)
    db.commit()
    return {"id": draft_id, "savedAt": _draft_time(row.updated_at), "data": private_values(data)}


@router.delete("/drafts/{draft_id}", status_code=204)
def remove_draft(draft_id: str, db: Session = Depends(get_db), current_user: User = Depends(can_write)):
    draft_id = _draft_id(draft_id)
    row = db.get(InspectionDraft, (draft_id, current_user.id))
    if row:
        content = get_inspection_draft(current_user.id, draft_id)
        _record_draft_history(db, current_user.id, draft_id, content, event="removed",
                              report_id=row.report_id, registration_number=row.registration_number,
                              scan_number=row.scan_number)
        db.delete(row)
        db.commit()


@router.get("/form-schema")
def get_report_form_schema(db: Session = Depends(get_db), current_user: User = Depends(can_read_form)):
    saved = db.get(InspectionReportFormSchema, "default")
    return {"sections": saved.sections if saved else None}


@router.put("/form-schema")
def update_report_form_schema(payload: dict, db: Session = Depends(get_db), current_user: User = Depends(can_edit_form)):
    sections = payload.get("sections") if isinstance(payload, dict) else None
    allowed = {"text", "number", "date", "datetime", "textarea", "status", "yesno", "select", "multiphoto", "file", "signature", "diagram", "reference"}
    if not isinstance(sections, list) or not sections or len(sections) > 40:
        raise HTTPException(400, "The form must contain between 1 and 40 sections.")
    keys, total_fields = set(), 0
    for section in sections:
        if not isinstance(section, dict) or not isinstance(section.get("title"), str) or not section["title"].strip() or not isinstance(section.get("fields"), list):
            raise HTTPException(400, "Each section needs a title and fields.")
        for field in section["fields"]:
            if (not isinstance(field, dict) or not isinstance(field.get("key"), str) or not field["key"].strip()
                    or not isinstance(field.get("label"), str) or not field["label"].strip()
                    or not isinstance(field.get("type"), str) or field["type"] not in allowed):
                raise HTTPException(400, "Every field needs a key, label, and supported type.")
            key = field["key"]
            if len(key) > 80 or not key.replace("_", "").isalnum() or key in keys:
                raise HTTPException(400, "Field keys must be unique and use letters, numbers, or underscores.")
            keys.add(key)
            total_fields += 1
            if field["type"] == "select" and (not isinstance(field.get("options"), list) or not field["options"] or any(not isinstance(option, str) or not option.strip() for option in field["options"])):
                raise HTTPException(400, "Select fields need at least one option.")
    if total_fields > 500:
        raise HTTPException(400, "The form cannot contain more than 500 fields.")
    saved = db.get(InspectionReportFormSchema, "default")
    if saved:
        saved.sections = sections
    else:
        db.add(InspectionReportFormSchema(id="default", sections=sections))
    db.commit()
    return {"sections": sections}


@router.get("/storage-usage")
def get_storage_usage(current_user: User = Depends(require_owner)):
    from core.r2_client import storage_usage

    try:
        return storage_usage()
    except Exception:
        raise HTTPException(502, "Cloudflare storage usage is temporarily unavailable.")


def _can_edit(report, request: Request) -> bool:
    return "reports.review" in request.state.permissions or report.created_by == request.state.user_id


def _can_delete_uploaded_scan2(report, request: Request) -> bool:
    return (is_scan2(report.registration_number) and bool(report.file_name)
            and report.status != STATUS_CHECKED and report.created_by == request.state.user_id
            and "reports2.view" in request.state.permissions)


def _to_out(report, request: Request, service: ReportService, schema=InspectionReportOut):
    out = schema.model_validate(service.annotate(report))
    if out.url.startswith("/"):
        out.url = str(request.base_url).rstrip("/") + f"/reports/{report.id}/download"
    out.editable = report.status != "checked" and _can_edit(report, request)
    out.can_delete = _can_delete_uploaded_scan2(report, request)
    out.can_approve = (request.state.user_role.value in out.waiting_for
                       and approval_permission(report) in request.state.permissions)
    return out


def _get_report_or_404(service: ReportService, report_id: uuid.UUID, lock=False):
    report = service.get(report_id, lock=lock)
    if not report:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Inspection report not found.")
    return report


def _finalizing_draft(db: Session, user: User, draft_id: str | None, report_id=None):
    if not draft_id:
        return None, set()
    draft_id = _draft_id(draft_id)
    row = db.get(InspectionDraft, (draft_id, user.id))
    if not row or row.report_id != report_id:
        raise HTTPException(404, "Inspection draft not found.")
    refs = set()
    _collect_urls(json.loads(get_inspection_draft(user.id, draft_id))["data"], refs)
    return row, refs


def _finish_draft(db: Session, user: User, row, completed_report_id=None):
    if row:
        try:
            content = get_inspection_draft(user.id, row.id)
            _record_draft_history(db, user.id, row.id, content, event="completed",
                                  report_id=completed_report_id or row.report_id,
                                  registration_number=row.registration_number,
                                  scan_number=row.scan_number)
        except Exception:
            # A successful report must not erase the only recoverable draft if
            # archival storage is unavailable. The active draft can be retried.
            logger.exception("Could not archive completed inspection draft %s", row.id)
            db.rollback()
            return
        db.delete(row)
        db.commit()


@router.post("/attachments", response_model=ReportAttachmentRefs, status_code=status.HTTP_201_CREATED)
def upload_report_attachments(
    payload: ReportAttachmentUpload,
    db: Session = Depends(get_db),
    current_user: User = Depends(can_write),
):
    """Photos go up in small batches before the report is saved, so the save
    request itself stays small however many photos the report has."""
    return {"refs": ReportService(db, current_user).upload_attachments(payload.files)}


@router.post("/pdf-images")
def get_pdf_images(
    payload: ReportPdfImages,
    db: Session = Depends(get_db),
    current_user: User = Depends(can_read_form),
):
    """Return only images belonging to this user's report or cloud draft.

    R2 signed URLs display in <img> but R2 has no canvas CORS policy, so
    html2canvas needs same-origin image data to include them in a PDF.
    """
    allowed: set[str] = set()
    if payload.report_id:
        report = _get_report_or_404(ReportService(db, current_user), payload.report_id)
        if report.created_by != current_user.id and not ({"reports.view", "reports2.view"} & PermissionService(db).for_user(current_user)):
            raise HTTPException(403, "Inspection report access is required.")
        _collect_urls(report.form_data, allowed)
    if payload.draft_id:
        draft = db.get(InspectionDraft, (_draft_id(payload.draft_id), current_user.id))
        if draft:
            _collect_urls(json.loads(get_inspection_draft(current_user.id, draft.id))["data"], allowed)
    canonical_allowed = {canonical_url(ref) for ref in allowed}
    result = []
    for ref in payload.refs:
        canonical = canonical_url(ref)
        if canonical not in canonical_allowed and _verified_attachment(ref, current_user.id) != canonical:
            raise HTTPException(403, "Inspection image is not part of this report or draft.")
        content_type, content = get_form_attachment_image(canonical)
        result.append(f"data:{content_type};base64,{base64.b64encode(content).decode('ascii')}")
    return {"images": result}


@router.post("/pdf", response_model=InspectionReportOut, status_code=status.HTTP_201_CREATED)
async def upload_report_pdf(
    request: Request,
    file: UploadFile = File(...),
    registration_number: str | None = Form(default=None, max_length=60),
    file_name: str | None = Form(default=None, max_length=200),
    inspection_number: int = Form(default=1),
    vehicle_title: str | None = Form(default=None, max_length=255),
    buyer_name: str | None = Form(default=None, max_length=255),
    form_data: UploadFile | None = File(default=None),
    draft_id: str | None = Form(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("reports.create", "reports.upload", "reports2.view")),
):
    permissions = PermissionService(db).for_user(current_user)
    if inspection_number == 2:
        if "reports2.view" not in permissions:
            raise HTTPException(403, "Inspection Report 2 access is required.")
        if not file_name or not file_name.strip():
            raise HTTPException(400, "Choose a name for Inspection Report 2.")
        if form_data is not None:
            raise HTTPException(400, "Use the inspection form to create a generated report.")
        base_name = file_name.strip()
        if base_name.lower().endswith(" inspection 2"):
            base_name = base_name[:-len(" inspection 2")].rstrip()
        if not base_name:
            raise HTTPException(400, "Enter a registration number before uploading.")
        file_name = f"{base_name} Inspection 2"
        registration_number = f"{base_name}-Inspection Report 2"
        if len(registration_number) > 60:
            raise HTTPException(400, "Registration number is too long.")
        repository = ReportRepository(db)
        if repository.find_by_registration(registration_number) or repository.find_by_registration(f"{base_name}{LEGACY_COPY_SUFFIX}"):
            raise HTTPException(409, "An Inspection Report 2 already exists for this name.")
    elif inspection_number != 1:
        raise HTTPException(400, "Invalid inspection number.")
    elif not ({"reports.create", "reports.upload"} & permissions):
        raise HTTPException(403, "Inspection report upload permission is required.")
    if file.content_type != "application/pdf":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Only PDF files are accepted.")

    parsed_form_data = await _parse_form_data(form_data)
    draft, draft_refs = _finalizing_draft(db, current_user, draft_id)
    if current_user.role.value == "ceo" and inspection_number == 1 and parsed_form_data is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="CEO access does not include PDF uploads.")
    if current_user.role.value == "admin" and (parsed_form_data is not None or not file_name):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Admins must choose a name for a PDF upload.")

    content = await file.read(get_settings().max_report_pdf_bytes + 1)
    if len(content) > get_settings().max_report_pdf_bytes:
        raise HTTPException(413, f"PDF exceeds the {get_settings().max_report_pdf_bytes // (1024 * 1024)} MB limit.")
    service = ReportService(db, current_user)
    report = await run_in_threadpool(service.upload_pdf,
        content,
        registration_number=registration_number,
        file_name=file_name,
        vehicle_title=vehicle_title,
        buyer_name=buyer_name,
        created_by=current_user.id,
        technician_name=current_user.full_name,
        form_data=parsed_form_data,
        allowed_refs=draft_refs,
    )
    _finish_draft(db, current_user, draft, report.id)
    if not draft:
        _archive_report_without_draft(db, current_user, report)
    return _to_out(report, request, service)


async def _parse_form_data(form_data: UploadFile | None):
    # Arrives as a JSON file part rather than a text field: Starlette caps text
    # fields at 1MB, and the form data holds every inspection photo.
    if form_data is None:
        return None
    try:
        raw = await form_data.read(get_settings().max_request_body_bytes + 1)
        if len(raw) > get_settings().max_request_body_bytes:
            raise HTTPException(413, "Report data is too large.")
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError("Expected an object")
        return value
    except (TypeError, ValueError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid form_data payload.")


@router.put("/{report_id}/pdf", response_model=InspectionReportOut)
async def replace_report_pdf(
    report_id: uuid.UUID,
    request: Request,
    file: UploadFile = File(...),
    registration_number: str | None = Form(default=None, max_length=60),
    vehicle_title: str | None = Form(default=None, max_length=255),
    buyer_name: str | None = Form(default=None, max_length=255),
    form_data: UploadFile | None = File(default=None),
    draft_id: str | None = Form(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(can_write),
):
    if file.content_type != "application/pdf":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Only PDF files are accepted.")

    service = ReportService(db, current_user)
    report = await run_in_threadpool(_get_report_or_404, service, report_id, True)
    service.require_editor(report, current_user)
    parsed_form_data = await _parse_form_data(form_data)
    draft, draft_refs = _finalizing_draft(db, current_user, draft_id, report_id)

    content = await file.read(get_settings().max_report_pdf_bytes + 1)
    if len(content) > get_settings().max_report_pdf_bytes:
        raise HTTPException(413, f"PDF exceeds the {get_settings().max_report_pdf_bytes // (1024 * 1024)} MB limit.")
    try:
        report = await run_in_threadpool(service.replace_pdf,
            report,
            content,
            registration_number=registration_number,
            vehicle_title=vehicle_title,
            buyer_name=buyer_name,
            technician_name=current_user.full_name,
            form_data=parsed_form_data,
            current_user=current_user,
            allowed_refs=draft_refs,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc))
    _finish_draft(db, current_user, draft, report.id)
    return _to_out(report, request, service)


@router.get("/", response_model=list[InspectionReportOut])
def list_reports(
    request: Request,
    q: str | None = Query(default=None, max_length=120, description="Search by registration number, vehicle, buyer or technician"),
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=100000),
    status_filter: str | None = Query(default=None, alias="status", description=f"One of {REPORT_STATUSES}"),
    db: Session = Depends(get_db),
    current_user: User = Depends(can_read),
):
    if status_filter and status_filter not in REPORT_STATUSES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"status must be one of {REPORT_STATUSES}")
    service = ReportService(db, current_user)
    return [_to_out(report, request, service) for report in service.list_all(q, status_filter, limit, offset)]


@router.get("/copies", response_model=list[InspectionReportPair])
def list_report_pairs(request: Request, q: str = Query(default="", max_length=120),
                      limit: int = Query(default=50, ge=1, le=100),
                      offset: int = Query(default=0, ge=0, le=100000),
                      copies_only: bool = Query(default=False, description="Only reports with an Inspection Report 2, newest copy first"),
                      db: Session = Depends(get_db), current_user: User = Depends(require_permission("reports2.view"))):
    service = ReportService(db, current_user)
    return [{"original": _to_out(original, request, service) if original else None, "copy": _to_out(copy, request, service) if copy else None}
            for original, copy in ReportRepository(db).list_with_copies(q, limit, offset, copies_only)]


@router.get("/{report_id}", response_model=InspectionReportDetail)
def get_report(
    report_id: uuid.UUID,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(can_read),
):
    service = ReportService(db, current_user)
    report = _get_report_or_404(service, report_id)
    return _to_out(report, request, service, InspectionReportDetail)


def _pdf_response(report_id: uuid.UUID, db: Session, current_user: User, disposition: str) -> Response:
    # Fetching report.url directly from the browser fails silently: the R2
    # bucket has no CORS policy for the frontend's origin, so fetch()/blob
    # downloads are blocked. Proxying the bytes through the API (same origin
    # as the app) lets us control Content-Disposition: "attachment" gives a
    # real download, "inline" opens the PDF in the browser's viewer.
    service = ReportService(db, current_user)
    report = _get_report_or_404(service, report_id)
    content = service.get_pdf_bytes(report)
    if not content:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Report PDF not found.")

    filename = f"{report.file_name or report.registration_number or report.vehicle_title or 'inspection-report'}.pdf"
    safe_filename = "".join(c for c in filename if c.isascii() and (c.isalnum() or c in " ._-")) or "inspection-report.pdf"
    return Response(
        content=content,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'{disposition}; filename="{safe_filename}"; filename*=UTF-8\'\'{quote(filename, safe="")}',
            # The blanket default-src 'none' policy stops browsers' built-in PDF viewer.
            "Content-Security-Policy": "frame-ancestors 'none'",
        },
    )


@router.get("/{report_id}/download")
def download_report_pdf(
    report_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(can_read),
):
    return _pdf_response(report_id, db, current_user, "attachment")


@router.get("/{report_id}/view")
def view_report_pdf(
    report_id: uuid.UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(can_read),
):
    return _pdf_response(report_id, db, current_user, "inline")


@router.put("/{report_id}", response_model=InspectionReportOut)
def update_report(
    report_id: uuid.UUID,
    payload: InspectionReportUpdate,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("reports.review")),
):
    service = ReportService(db, current_user)
    report = _get_report_or_404(service, report_id, True)
    try:
        report = service.update_fields(report, **payload.model_dump())
    except PermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc))
    return _to_out(report, request, service)


@router.post("/{report_id}/scan2", response_model=InspectionReportOut, status_code=status.HTTP_201_CREATED)
def create_scan2_report(
    report_id: uuid.UUID,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("reports2.create")),
):
    service = ReportService(db, current_user)
    report = _get_report_or_404(service, report_id, True)
    try:
        copy = service.create_scan2(report, created_by=current_user.id, technician_name=current_user.full_name)
    except FileExistsError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    _archive_report_without_draft(db, current_user, copy)
    return _to_out(copy, request, service)


@router.patch("/{report_id}/status", response_model=InspectionReportOut)
def update_report_status(
    report_id: uuid.UUID,
    payload: InspectionReportStatusUpdate,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("reports.review")),
):
    service = ReportService(db, current_user)
    report = _get_report_or_404(service, report_id, True)
    try:
        report = service.set_status(report, payload.status, current_user)
    except PermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    return _to_out(report, request, service)


@router.patch("/{report_id}/approve", response_model=InspectionReportOut)
def approve_report(
    report_id: uuid.UUID,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("reports.approve", "reports2.approve")),
):
    """A role with the Approve tick approves a pending report before the owner checks it."""
    service = ReportService(db, current_user)
    report = _get_report_or_404(service, report_id, True)
    try:
        report = service.approve(report, current_user, request.state.permissions)
    except PermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    return _to_out(report, request, service)


@router.delete("/{report_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_report(
    report_id: uuid.UUID,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("reports.create", "reports.review", "reports2.view")),
):
    service = ReportService(db, current_user)
    report = _get_report_or_404(service, report_id, True)
    if is_scan2(report.registration_number) and report.file_name:
        if not _can_delete_uploaded_scan2(report, request):
            raise HTTPException(403, "Only the uploader can delete an Inspection Report 2 before final owner approval.")
    elif "reports.review" not in request.state.permissions:
        if "reports.create" not in request.state.permissions:
            raise HTTPException(403, "You do not have permission to delete this report.")
        if report.status != STATUS_PENDING:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only pending reports can be deleted before the owner reviews them.",
            )
        if report.created_by != current_user.id:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You can only delete your own reports.")
    service.delete(report)
