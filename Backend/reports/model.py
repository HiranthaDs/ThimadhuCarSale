import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, func, JSON, Integer
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from core.database import Base

STATUS_PENDING = "pending"
STATUS_CHECKED = "checked"
STATUS_NEEDS_MODIFICATIONS = "needs_modifications"

REPORT_STATUSES = (STATUS_PENDING, STATUS_CHECKED, STATUS_NEEDS_MODIFICATIONS)


class InspectionReport(Base):
    __tablename__ = "inspection_reports"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    registration_number: Mapped[str | None] = mapped_column(String(60), nullable=True)
    file_name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    vehicle_title: Mapped[str | None] = mapped_column(String(255), nullable=True)
    buyer_name: Mapped[str | None] = mapped_column(String(255), nullable=True)
    technician_name: Mapped[str | None] = mapped_column(String(255), nullable=True)
    url: Mapped[str] = mapped_column(String(1000), nullable=False)
    status: Mapped[str] = mapped_column(String(30), nullable=False, default=STATUS_PENDING, server_default=STATUS_PENDING)
    form_data: Mapped[dict | None] = mapped_column(JSONB().with_variant(JSON(), "sqlite"), nullable=True)
    # Approvals of the current version before the owner checks it: {"role", "name", "at"}.
    role_approvals: Mapped[list] = mapped_column(JSON, nullable=False, default=list, server_default="[]")


class InspectionReportFormSchema(Base):
    __tablename__ = "inspection_report_form_schema"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default="default")
    sections: Mapped[list] = mapped_column(JSONB().with_variant(JSON(), "sqlite"), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())


class InspectionDraft(Base):
    __tablename__ = "inspection_drafts"

    id: Mapped[str] = mapped_column(String(100), primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"), primary_key=True, index=True)
    report_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("inspection_reports.id"), nullable=True)
    registration_number: Mapped[str | None] = mapped_column(String(60), nullable=True)
    scan_number: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())


class InspectionDraftHistory(Base):
    __tablename__ = "inspection_draft_history"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id"), nullable=False, index=True)
    draft_id: Mapped[str] = mapped_column(String(100), nullable=False)
    # No foreign key: history must survive deletion of a completed report.
    report_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    registration_number: Mapped[str | None] = mapped_column(String(60), nullable=True)
    scan_number: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    event: Mapped[str] = mapped_column(String(20), nullable=False)
    source_history_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    # Autosave events record metadata; lifecycle events retain full snapshots.
    storage_key: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
