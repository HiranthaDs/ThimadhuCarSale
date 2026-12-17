"""Regression tests with an isolated database and mocked object storage."""
import asyncio
import base64
import io
import os
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

# The reset module installs isolated configuration before application imports.
import test_password_reset as reset_tests
os.environ["R2_ACCOUNT_ID"] = "test-account"
os.environ["R2_ACCESS_KEY_ID"] = "test-key"
os.environ["R2_SECRET_ACCESS_KEY"] = "test-secret"
os.environ["R2_REPORTS_BUCKET"] = "reports"
os.environ["R2_BLACKLIST_BUCKET"] = "blacklist"
from fastapi import FastAPI, HTTPException, Request
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool
from PIL import Image
from pypdf import PdfWriter
from auth.model import User, UserRole, AuthSession
from auth.service import AuthService
from auth.schema import LoginRequest
from auth.router import router as auth_router
from core.database import Base, get_db
from core.config import get_settings
from core.security import decode_access_token
from core.middleware import BodySizeLimitMiddleware
from core.media import decode_data_url, validate_file
from core.rate_limit import consume
from core.r2_client import (upload_report_pdf, existing_reference, private_url,
                           canonical_url, delete_form_attachment, delete_report_pdf)
from reports.model import InspectionReport
from reports.service import ReportService, _offload_form_data, report_identifier
from reports.router import router as reports_router
from reports.repository import ReportRepository
from clients.model import ClientProfile, ClientProfileStatus
from clients.schema import ClientProfileCreate, ClientProfileUpdate
from clients.service import ClientProfileService
from blacklist.schema import VehicleBlacklistCreate, VehicleBlacklistUpdate
from blacklist.service import VehicleBlacklistService
from activity.model import ActivityLog
import main  # Register all application models, without running migrations.

async def request(app, path, body=None, method="POST", cookie=None, origin="http://localhost:5173", chunks=None, content_type="application/json"):
    headers=[(b"content-type",content_type.encode()),(b"host",b"localhost")]
    if cookie: headers.append((b"cookie",cookie.encode()))
    if origin: headers.append((b"origin",origin.encode()))
    scope={"type":"http","asgi":{"version":"3.0"},"http_version":"1.1","method":method,
           "scheme":"https","path":path,"raw_path":path.encode(),"query_string":b"",
           "root_path":"","headers":headers,"client":("127.0.0.1",123),"server":("localhost",443)}
    import json
    pending=list(chunks or [json.dumps(body or {}).encode()]); messages=[]
    async def receive():
        if pending:
            chunk=pending.pop(0)
            return {"type":"http.request","body":chunk,"more_body":bool(pending)}
        return {"type":"http.disconnect"}
    async def send(message): messages.append(message)
    await app(scope,receive,send)
    start=next(m for m in messages if m["type"]=="http.response.start")
    raw=b"".join(m.get("body",b"") for m in messages if m["type"]=="http.response.body")
    return start["status"], json.loads(raw) if raw else None, dict(start["headers"])

def pdf(active=False):
    writer=PdfWriter(); writer.add_blank_page(width=100,height=100)
    if active: writer.add_js("app.alert('test')")
    output=io.BytesIO(); writer.write(output); return output.getvalue()

class SecurityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls): cls.password_hash=reset_tests.hash_password("Original123!")
    def setUp(self):
        self.engine=create_engine("sqlite+pysqlite:///:memory:",connect_args={"check_same_thread":False},poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.db=Session(self.engine,expire_on_commit=False)
        self.user=User(email="owner@example.com",full_name="Owner",role=UserRole.owner,is_active=True,hashed_password=self.password_hash)
        self.db.add(self.user);self.db.commit()
        self.app=FastAPI();self.app.include_router(auth_router);self.app.include_router(reports_router)
        self.app.dependency_overrides[get_db]=lambda:self.db
    def tearDown(self): self.db.close();self.engine.dispose()
    def request(self,*args,**kwargs): return asyncio.run(request(self.app,*args,**kwargs))
    def login(self):
        status,data,headers=self.request("/auth/login",{"email":self.user.email,"password":"Original123!"})
        self.assertEqual(status,200);self.assertNotIn("access_token",data)
        raw=headers[b"set-cookie"].decode();self.assertIn("HttpOnly",raw)
        self.assertIn("Max-Age=86400", raw)
        return raw.split(";",1)[0]
    def test_cookie_login_csrf_and_logout(self):
        status,_,_=self.request("/auth/login",{"email":self.user.email,"password":"Original123!"},origin="https://evil.example")
        self.assertEqual(status,403)
        cookie=self.login()
        self.assertEqual(self.request("/auth/me",method="GET",cookie=cookie)[0],200)
        self.assertEqual(self.request("/auth/logout",cookie=cookie,origin=None)[0],403)
        self.assertEqual(self.request("/auth/logout",cookie=cookie)[0],204)
        self.assertEqual(self.request("/auth/me",method="GET",cookie=cookie)[0],401)
    def test_cookie_session_lasts_24_hours_from_login(self):
        cookie = self.login()
        settings = get_settings()
        self.assertEqual(settings.access_token_expire_minutes, 1440)
        token = cookie.split("=", 1)[1]
        token_expiry = datetime.fromtimestamp(decode_access_token(token)["exp"], timezone.utc)
        session = self.db.scalar(select(AuthSession).where(AuthSession.user_id == self.user.id))
        expiry = session.expires_at.replace(tzinfo=timezone.utc) if session.expires_at.tzinfo is None else session.expires_at
        self.assertGreater(expiry, datetime.now(timezone.utc) + timedelta(hours=23, minutes=59))
        self.assertLess(abs((expiry - token_expiry).total_seconds()), 2)
        session.expires_at = datetime.now(timezone.utc) + timedelta(minutes=20)
        self.db.commit()
        status, _, headers = self.request("/auth/me", method="GET", cookie=cookie)
        self.assertEqual(status, 200)
        self.assertNotIn(b"set-cookie", headers)
        self.db.refresh(session)
        expires = session.expires_at.replace(tzinfo=timezone.utc) if session.expires_at.tzinfo is None else session.expires_at
        self.assertLess(expires, datetime.now(timezone.utc) + timedelta(minutes=21))
        session.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
        self.db.commit()
        self.assertEqual(self.request("/auth/me", method="GET", cookie=cookie)[0], 401)
    def test_name_change_shows_previous_name_and_keeps_session(self):
        cookie=self.login()
        status,body,_=self.request("/auth/me/name",{"full_name":"  New   Owner  "},method="PATCH",cookie=cookie)
        self.assertEqual(status,200)
        self.assertEqual(body["full_name"],"New Owner")
        self.assertEqual(body["former_name"],"Owner")
        self.assertEqual(self.request("/auth/me",method="GET",cookie=cookie)[1]["full_name"],"New Owner")
        status,body,_=self.request("/auth/me/name",{"full_name":"Final Owner"},method="PATCH",cookie=cookie)
        self.assertEqual(status,200)
        self.assertEqual(body["former_name"],"New Owner")
        self.assertEqual(self.request("/auth/me/name",{"full_name":"   "},method="PATCH",cookie=cookie)[0],422)
    def test_cloud_inspection_drafts_keep_history_after_move_remove_and_complete(self):
        cookie = self.login()
        objects = {}
        snapshots = {}
        def put(user_id, draft_id, content): objects[(user_id, draft_id)] = content
        def get(user_id, draft_id): return objects[(user_id, draft_id)]
        def snapshot(user_id, snapshot_id, content):
            key = f"inspection-drafts/history/{user_id}/{snapshot_id}.json"
            snapshots[key] = content
            return key
        with patch("reports.router.put_inspection_draft", side_effect=put), \
             patch("reports.router.get_inspection_draft", side_effect=get), \
             patch("reports.router.put_inspection_draft_snapshot", side_effect=snapshot), \
             patch("reports.router.get_inspection_draft_snapshot", side_effect=lambda user_id, key: snapshots[key]):
            base = {"data": {"registrationNumber": "ABC-123"}, "sections": []}
            self.assertEqual(self.request("/reports/drafts/new", base, method="PUT", cookie=cookie)[0], 200)
            self.assertEqual(self.request("/reports/drafts", method="GET", cookie=cookie)[1][0]["registrationNumber"], "ABC-123")
            paused = "paused:" + str(uuid.uuid4())
            self.assertEqual(self.request(f"/reports/drafts/{paused}", {**base, "sourceId": "new"}, method="PUT", cookie=cookie)[0], 200)
            self.assertEqual(len(self.request("/reports/drafts", method="GET", cookie=cookie)[1]), 1)
            self.assertEqual(self.request(f"/reports/drafts/{paused}", method="GET", cookie=cookie)[1]["data"]["registrationNumber"], "ABC-123")
            for _ in range(9):
                draft_id = "paused:" + str(uuid.uuid4())
                self.assertEqual(self.request(f"/reports/drafts/{draft_id}", base, method="PUT", cookie=cookie)[0], 200)
            self.assertEqual(self.request("/reports/drafts/new", base, method="PUT", cookie=cookie)[0], 409)
            self.assertEqual(self.request(f"/reports/drafts/{paused}", method="DELETE", cookie=cookie)[0], 204)
            self.assertEqual(len(self.request("/reports/drafts", method="GET", cookie=cookie)[1]), 9)
            history = self.request("/reports/draft-history", method="GET", cookie=cookie)[1]
            removed = next(item for item in history if item["event"] == "removed" and item["draftId"] == paused)
            self.assertEqual(self.request(f'/reports/draft-history/{removed["id"]}', method="GET", cookie=cookie)[1]["data"]["registrationNumber"], "ABC-123")
            saved_event = next(item for item in history if item["event"] == "saved")
            self.assertEqual(self.request(f'/reports/draft-history/{saved_event["id"]}', method="GET", cookie=cookie)[0], 409)
            self.assertTrue(any(item["event"] == "removed" and item["registrationNumber"] == "ABC-123"
                                for item in self.request("/reports/draft-history/all", method="GET", cookie=cookie)[1]))
            self.assertIn((self.user.id, paused), objects)
            status, restored, _ = self.request(f'/reports/draft-history/{removed["id"]}/restore', method="POST", cookie=cookie)
            self.assertEqual(status, 200)
            self.assertEqual(restored["registrationNumber"], "ABC-123")
            self.assertEqual(self.request(f'/reports/draft-history/{removed["id"]}/restore', method="POST", cookie=cookie)[0], 409)
            self.assertEqual(self.request(f'/reports/drafts/{restored["id"]}', method="GET", cookie=cookie)[1]["data"]["registrationNumber"], "ABC-123")
            from reports.router import _finalizing_draft, _finish_draft
            remaining = self.request("/reports/drafts", method="GET", cookie=cookie)[1][0]["id"]
            row, refs = _finalizing_draft(self.db, self.user, remaining)
            self.assertEqual(refs, set())
            _finish_draft(self.db, self.user, row)
            self.assertEqual(self.request(f"/reports/drafts/{remaining}", method="GET", cookie=cookie)[0], 404)
            self.assertIn((self.user.id, remaining), objects)
            self.assertTrue(any(item["event"] == "completed" and item["draftId"] == remaining
                                for item in self.request("/reports/draft-history", method="GET", cookie=cookie)[1]))
            still_active = self.request("/reports/drafts", method="GET", cookie=cookie)[1][0]["id"]
            row, _ = _finalizing_draft(self.db, self.user, still_active)
            with patch("reports.router.put_inspection_draft_snapshot", side_effect=RuntimeError("storage unavailable")):
                _finish_draft(self.db, self.user, row)
            self.assertEqual(self.request(f"/reports/drafts/{still_active}", method="GET", cookie=cookie)[0], 200)

    def test_submitted_report_without_draft_is_visible_in_archive(self):
        from reports.router import _archive_report_without_draft, list_draft_history
        report = ReportRepository(self.db).create(created_by=self.user.id,
            registration_number="ABC-123", url="r2://reports/test.pdf")
        _archive_report_without_draft(self.db, self.user, report)
        request = SimpleNamespace(state=SimpleNamespace(
            permissions={"reports.create", "reports.review"}, user_id=self.user.id))
        rows = list_draft_history(request, event="archived", all_users=True,
                                  limit=100, offset=0, db=self.db, current_user=self.user)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["reportId"], str(report.id))
        self.assertTrue(rows[0]["reportExists"])
        self.assertTrue(rows[0]["canDeleteReport"])
    def test_shared_rate_limit(self):
        consume(self.db,"test","caller",1,60)
        with Session(self.engine) as second:
            with self.assertRaises(HTTPException) as caught: consume(second,"test","caller",1,60)
        self.assertEqual(caught.exception.status_code,429)
    def test_pdf_names_cannot_overwrite_another_upload(self):
        with patch("core.r2_client._put") as put:
            first=upload_report_pdf(pdf(),"ABC");second=upload_report_pdf(pdf(),"ABC")
        self.assertNotEqual(first,second);self.assertNotEqual(put.call_args_list[0].args[1],put.call_args_list[1].args[1])
    def test_foreign_attachment_reference_rejected(self):
        for value in ("r2://reports/client-documents/other.pdf","https://evil.example/test.png","data:image/svg+xml;base64,AAAA"):
            with self.subTest(value=value),self.assertRaises(HTTPException): _offload_form_data({"photo":value},["r2://reports/mine.png"])
        self.assertEqual(existing_reference("r2://reports/mine.png",["r2://reports/mine.png"]),"r2://reports/mine.png")
    def test_copy_attachment_deletion_does_not_delete_shared_object(self):
        with patch("core.r2_client._client") as storage:
            delete_form_attachment("r2://reports/shared.png");delete_report_pdf("r2://reports/shared.pdf")
        storage.delete_object.assert_not_called()
    def test_validated_images_and_pdfs(self):
        buffer=io.BytesIO();Image.new("RGB",(2,2)).save(buffer,format="PNG")
        value="data:image/png;base64,"+base64.b64encode(buffer.getvalue()).decode()
        self.assertEqual(decode_data_url(value)[0],"image/png")
        self.assertEqual(validate_file(pdf(),"application/pdf"),pdf())
        for content,mime in [(b"<html>not png</html>","image/png"),(pdf(True),"application/pdf"),(b"%PDF-not-valid","application/pdf")]:
            with self.subTest(mime=mime),self.assertRaises(HTTPException): validate_file(content,mime)
    def test_browser_generated_pdf_is_accepted(self):
        from pathlib import Path
        content = Path(__file__).with_name("browser-report.pdf").read_bytes()
        self.assertEqual(validate_file(content, "application/pdf"), content)

    def test_report_permissions_and_audit(self):
        service=ReportService(self.db,self.user)
        with patch("reports.service.upload_report_pdf",return_value="r2://reports/a.pdf"):
            report=service.upload_pdf(pdf(),created_by=self.user.id,registration_number="ABC")
        intruder=SimpleNamespace(role=UserRole.technician,id=uuid.uuid4())
        with self.assertRaises(HTTPException): service.require_editor(report,intruder)
        self.assertEqual(self.db.scalar(select(ActivityLog)).action,"report.create")
        cookie=self.login()
        status,body,_=self.request(f"/reports/{report.id}",method="GET",cookie=cookie)
        self.assertEqual(status,200);self.assertTrue(body["editable"])
        self.assertTrue(body["url"].startswith("https://"));self.assertIn("X-Amz-Signature",body["url"])

    def test_uploaded_report_keeps_chosen_file_name(self):
        service = ReportService(self.db, self.user)
        with patch("reports.service.upload_report_pdf", return_value="r2://reports/named.pdf"):
            report = service.upload_pdf(pdf(), created_by=self.user.id, file_name=" Customer inspection.pdf ")
        self.assertEqual(report.file_name, "Customer inspection")
        self.assertIsNone(report.registration_number)
        self.assertEqual([item.id for item in service.list_all("Customer inspection")], [report.id])
        with patch("reports.service.upload_report_pdf") as upload:
            with self.assertRaises(HTTPException):
                service.upload_pdf(pdf(), created_by=self.user.id, file_name="../invalid")
            upload.assert_not_called()

    def test_admin_can_upload_named_pdf_without_report_creation_permission(self):
        admin = User(email="admin@example.com", full_name="Admin", role=UserRole.admin,
                     is_active=True, hashed_password=self.password_hash)
        self.db.add(admin)
        self.db.commit()
        status, data, headers = self.request("/auth/login", {"email": admin.email, "password": "Original123!"})
        self.assertEqual(status, 200)
        self.assertIn("reports.upload", data["user"]["permissions"])
        self.assertNotIn("reports.create", data["user"]["permissions"])
        cookie = headers[b"set-cookie"].decode().split(";", 1)[0]
        boundary = b"test-boundary"
        file_part = (b"--" + boundary + b"\r\nContent-Disposition: form-data; name=\"file\"; filename=\"report.pdf\"\r\n"
                     b"Content-Type: application/pdf\r\n\r\n" + pdf() + b"\r\n")
        name_part = (b"--" + boundary + b"\r\nContent-Disposition: form-data; name=\"file_name\"\r\n\r\n"
                     b"Admin inspection\r\n")
        content_type = "multipart/form-data; boundary=test-boundary"
        with patch("reports.service.upload_report_pdf", return_value="r2://reports/admin.pdf"):
            status, _, _ = self.request("/reports/pdf", cookie=cookie, chunks=[file_part + b"--" + boundary + b"--\r\n"], content_type=content_type)
            self.assertEqual(status, 400)
            status, data, _ = self.request("/reports/pdf", cookie=cookie,
                                           chunks=[file_part + name_part + b"--" + boundary + b"--\r\n"], content_type=content_type)
            self.assertEqual(status, 201)
            self.assertEqual(data["file_name"], "Admin inspection")

    def test_ceo_cannot_use_manual_upload_but_can_create_from_form(self):
        ceo = User(email="ceo@example.com", full_name="CEO", role=UserRole.ceo,
                   is_active=True, hashed_password=self.password_hash)
        self.db.add(ceo)
        self.db.commit()
        status, data, headers = self.request("/auth/login", {"email": ceo.email, "password": "Original123!"})
        self.assertEqual(status, 200)
        self.assertNotIn("reports.upload", data["user"]["permissions"])
        self.assertIn("reports.create", data["user"]["permissions"])
        cookie = headers[b"set-cookie"].decode().split(";", 1)[0]
        boundary = b"test-boundary"
        file_part = (b"--" + boundary + b"\r\nContent-Disposition: form-data; name=\"file\"; filename=\"report.pdf\"\r\n"
                     b"Content-Type: application/pdf\r\n\r\n" + pdf() + b"\r\n")
        name_part = (b"--" + boundary + b"\r\nContent-Disposition: form-data; name=\"file_name\"\r\n\r\n"
                     b"CEO upload\r\n")
        form_part = (b"--" + boundary + b"\r\nContent-Disposition: form-data; name=\"form_data\"; filename=\"form_data.json\"\r\n"
                     b"Content-Type: application/json\r\n\r\n{}\r\n")
        content_type = "multipart/form-data; boundary=test-boundary"
        with patch("reports.service.upload_report_pdf", return_value="r2://reports/ceo.pdf") as store:
            status, _, _ = self.request("/reports/pdf", cookie=cookie,
                                        chunks=[file_part + name_part + b"--" + boundary + b"--\r\n"], content_type=content_type)
            self.assertEqual(status, 403)
            store.assert_not_called()
            status, _, _ = self.request("/reports/pdf", cookie=cookie,
                                        chunks=[file_part + form_part + b"--" + boundary + b"--\r\n"], content_type=content_type)
            self.assertEqual(status, 201)

    def test_unregistered_vehicle_uses_vin_as_saved_identifier(self):
        vin = "JH4KA4650MC012345"
        self.assertEqual(report_identifier(" ABC-123 ", {"vin": vin}), "ABC-123")
        self.assertEqual(report_identifier(" ", {"vin": f" {vin} "}), vin)
        self.assertEqual(ClientProfileCreate(vehicle_number=" ", chassis_number=vin).vehicle_number, vin)
        with patch("reports.service.upload_report_pdf", return_value="r2://reports/vin.pdf"):
            report = ReportService(self.db, self.user).upload_pdf(
                pdf(), created_by=self.user.id, registration_number=" ", form_data={"vin": vin, "registrationNumber": ""})
        self.assertEqual(report.registration_number, vin)
        self.assertEqual(report.form_data["registrationNumber"], "")
        updated = ReportService(self.db, self.user).update_fields(report, registration_number=" ")
        self.assertEqual(updated.registration_number, vin)

    def test_blacklist_location_is_saved_and_searchable(self):
        service = VehicleBlacklistService(self.db)
        entry = service.create(VehicleBlacklistCreate(vehicle_number="ABC-123", location="Colombo Yard"), self.user)
        self.assertEqual(entry.location, "Colombo Yard")
        self.assertEqual([item.id for item in service.list_all("Colombo")], [entry.id])
        entry.mileage = "9000"  # Historical value remains when location is edited.
        self.db.commit()
        updated = service.update(entry.id, VehicleBlacklistUpdate(vehicle_number="ABC-123", location="Kandy Branch"), self.user)
        self.assertEqual(updated.location, "Kandy Branch")
        self.assertEqual(updated.mileage, "9000")
    def test_private_url_roundtrip(self):
        stored="r2://reports/a.pdf"
        # The application config is isolated; signing requires no network.
        signed=private_url(stored)
        self.assertEqual(canonical_url(signed),stored)
    def test_approved_content_requires_new_reviews(self):
        # A CEO (Approve ticked by default) has to review the edited content again.
        self.db.add(User(email="ceo@example.com",full_name="CEO",role=UserRole.ceo,is_active=True,hashed_password=self.password_hash))
        profile=ClientProfile(created_by=self.user.id,status=ClientProfileStatus.pending_owner)
        self.db.add(profile);self.db.commit()
        updated=ClientProfileService(self.db).update(profile.id,ClientProfileUpdate(local_client_name="Changed"),self.user)
        self.assertEqual(updated.status,ClientProfileStatus.pending_ceo)
    def test_copies_only_lists_newest_copy_first(self):
        from datetime import datetime, timedelta, timezone
        now=datetime.now(timezone.utc)
        for i,name in enumerate(["AAA-1","BBB-2","BBB-2-Inspection Report 2","AAA-1-Inspection Report 2","CCC-3"]):
            self.db.add(InspectionReport(registration_number=name,url="r2://reports/a.pdf",created_at=now+timedelta(minutes=i)))
        self.db.commit();repository=ReportRepository(self.db)
        pairs=repository.list_with_copies(copies_only=True)
        self.assertEqual([(o.registration_number,c.registration_number) for o,c in pairs],
                         [("AAA-1","AAA-1-Inspection Report 2"),("BBB-2","BBB-2-Inspection Report 2")])
        self.assertEqual(len(repository.list_with_copies()),3)
    def test_uploaded_report2_name_and_standalone_listing(self):
        cookie = self.login()
        boundary = "report2-test-boundary"
        body = (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"inspection_number\"\r\n\r\n2\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file_name\"\r\n\r\nCAY-1234 Inspection 2\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"report.pdf\"\r\n"
            f"Content-Type: application/pdf\r\n\r\n"
        ).encode() + pdf() + f"\r\n--{boundary}--\r\n".encode()
        with patch("reports.service.upload_report_pdf", return_value="r2://reports/uploaded.pdf"):
            status, result, _ = self.request("/reports/pdf", cookie=cookie, chunks=[body],
                                             content_type=f"multipart/form-data; boundary={boundary}")
        self.assertEqual(status, 201)
        self.assertEqual(result["file_name"], "CAY-1234 Inspection 2")
        self.assertEqual(result["registration_number"], "CAY-1234-Inspection Report 2")
        pairs = ReportRepository(self.db).list_with_copies(copies_only=True)
        self.assertEqual(len(pairs), 1)
        self.assertIsNone(pairs[0][0])
        self.assertEqual(pairs[0][1].id, uuid.UUID(result["id"]))
        self.assertEqual(len(ReportRepository(self.db).list_with_copies()), 1)
        status, listed, _ = self.request("/reports/copies", method="GET", cookie=cookie)
        self.assertEqual(status, 200)
        self.assertIsNone(listed[0]["original"])
        self.assertEqual(listed[0]["copy"]["file_name"], "CAY-1234 Inspection 2")
        status, _, _ = self.request("/reports/pdf", cookie=cookie, chunks=[body],
                                    content_type=f"multipart/form-data; boundary={boundary}")
        self.assertEqual(status, 409)
    def test_report2_view_access_can_upload_pdf(self):
        from permissions.service import PermissionService

        technician = User(email="view-only@example.com", full_name="View Only", role=UserRole.technician,
                          is_active=True, hashed_password=self.password_hash)
        ceo = User(email="ceo-report2@example.com", full_name="CEO", role=UserRole.ceo,
                   is_active=True, hashed_password=self.password_hash)
        self.db.add_all([technician, ceo])
        self.db.commit()
        PermissionService(self.db).update(technician.id, ["reports2.view"], self.user)
        boundary = "report2-access-test"
        for actor, name in ((technician, "VIEW-123"), (ceo, "CEO-456")):
            login_status, _, headers = self.request("/auth/login", {"email": actor.email, "password": "Original123!"})
            self.assertEqual(login_status, 200)
            cookie = headers[b"set-cookie"].decode().split(";", 1)[0]
            body = (
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"inspection_number\"\r\n\r\n2\r\n"
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"file_name\"\r\n\r\n{name}\r\n"
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"report.pdf\"\r\n"
                f"Content-Type: application/pdf\r\n\r\n"
            ).encode() + pdf() + f"\r\n--{boundary}--\r\n".encode()
            with patch("reports.service.upload_report_pdf", return_value="r2://reports/uploaded.pdf"):
                status, result, _ = self.request("/reports/pdf", cookie=cookie, chunks=[body],
                                                 content_type=f"multipart/form-data; boundary={boundary}")
            self.assertEqual(status, 201)
            self.assertEqual(result["file_name"], f"{name} Inspection 2")
    def test_uploaded_report2_can_only_be_deleted_by_uploader_before_owner_check(self):
        from permissions.service import PermissionService

        uploader = User(email="uploader@example.com", full_name="Uploader", role=UserRole.technician,
                        is_active=True, hashed_password=self.password_hash)
        other = User(email="other@example.com", full_name="Other", role=UserRole.ceo,
                     is_active=True, hashed_password=self.password_hash)
        self.db.add_all([uploader, other])
        self.db.commit()
        PermissionService(self.db).update(uploader.id, ["reports2.view"], self.user)
        report = InspectionReport(created_by=uploader.id, registration_number="CAY-1234-Inspection Report 2",
                                  file_name="CAY-1234 Inspection 2", url="r2://reports/uploaded.pdf", status="pending")
        self.db.add(report)
        self.db.commit()

        def cookie_for(user):
            status, _, headers = self.request("/auth/login", {"email": user.email, "password": "Original123!"})
            self.assertEqual(status, 200)
            return headers[b"set-cookie"].decode().split(";", 1)[0]

        uploader_cookie = cookie_for(uploader)
        other_cookie = cookie_for(other)
        status, pairs, _ = self.request("/reports/copies", method="GET", cookie=uploader_cookie)
        self.assertEqual(status, 200)
        self.assertTrue(pairs[0]["copy"]["can_delete"])
        status, pairs, _ = self.request("/reports/copies", method="GET", cookie=other_cookie)
        self.assertEqual(status, 200)
        self.assertFalse(pairs[0]["copy"]["can_delete"])
        self.assertEqual(self.request(f"/reports/{report.id}", method="DELETE", cookie=other_cookie)[0], 403)

        report.role_approvals = ["ceo"]
        self.db.commit()
        status, pairs, _ = self.request("/reports/copies", method="GET", cookie=uploader_cookie)
        self.assertTrue(pairs[0]["copy"]["can_delete"])
        report.status = "checked"
        self.db.commit()
        self.assertEqual(self.request(f"/reports/{report.id}", method="DELETE", cookie=uploader_cookie)[0], 403)
        status, pairs, _ = self.request("/reports/copies", method="GET", cookie=uploader_cookie)
        self.assertFalse(pairs[0]["copy"]["can_delete"])

        second = InspectionReport(created_by=uploader.id, registration_number="CAY-5678-Inspection Report 2",
                                  file_name="CAY-5678 Inspection 2", url="r2://reports/second.pdf", status="pending")
        self.db.add(second)
        self.db.commit()
        with patch("reports.service.delete_report_pdf") as delete_pdf:
            self.assertEqual(self.request(f"/reports/{second.id}", method="DELETE", cookie=uploader_cookie)[0], 204)
            delete_pdf.assert_called_once_with("r2://reports/second.pdf")
    def test_list_pagination(self):
        for i in range(3): self.db.add(InspectionReport(registration_number=str(i),url="r2://reports/a.pdf"))
        self.db.commit();repository=ReportRepository(self.db)
        first=repository.list_all(limit=2,offset=0);second=repository.list_all(limit=2,offset=2)
        self.assertEqual(len(first),2);self.assertEqual(len(second),1)
        self.assertFalse({r.id for r in first}&{r.id for r in second})
    def test_other_author_cannot_replace_pdf(self):
        service=ReportService(self.db,self.user)
        report=InspectionReport(created_by=uuid.uuid4(),status="pending",url="r2://reports/original.pdf")
        stranger=SimpleNamespace(role=UserRole.technician,id=uuid.uuid4())
        with patch("reports.service.upload_report_pdf") as upload:
            with self.assertRaises(HTTPException): service.replace_pdf(report,pdf(),current_user=stranger)
            upload.assert_not_called()

    def test_checked_report_cannot_be_replaced(self):
        report=InspectionReport(created_by=self.user.id,status="checked",url="r2://reports/original.pdf")
        with patch("reports.service.upload_report_pdf") as upload:
            with self.assertRaises(PermissionError): ReportService(self.db).replace_pdf(report,pdf(),current_user=self.user)
            upload.assert_not_called()

    def test_approved_client_cannot_be_edited_by_staff(self):
        profile=ClientProfile(created_by=self.user.id,status=ClientProfileStatus.approved)
        self.db.add(profile);self.db.commit()
        staff=SimpleNamespace(role=UserRole.accountant,id=uuid.uuid4())
        with self.assertRaises(HTTPException):
            ClientProfileService(self.db).update(profile.id,ClientProfileUpdate(local_client_name="Changed"),staff)

    def test_client_cannot_attach_someone_elses_document(self):
        with self.assertRaises(HTTPException):
            ClientProfileService(self.db).prepare_documents({"local_client_nic_image":"r2://reports/client-documents/other.png"})

    def test_client_pagination_filters_status_before_limit(self):
        from clients.repository import ClientProfileRepository
        self.db.add_all([ClientProfile(status=ClientProfileStatus.approved),ClientProfile(status=ClientProfileStatus.pending_owner)])
        self.db.commit()
        page=ClientProfileRepository(self.db).list_all(limit=1,status_filter=ClientProfileStatus.pending_owner)
        self.assertEqual(len(page),1)
        self.assertEqual(page[0].status,ClientProfileStatus.pending_owner)

    def test_copy_uses_new_name_and_preserves_original(self):
        service=ReportService(self.db,self.user)
        original=InspectionReport(created_by=self.user.id,registration_number="ABC-123",status="checked",url="r2://reports/original.pdf",form_data={"photo":"r2://reports/shared.png"})
        self.db.add(original);self.db.commit()
        with patch.object(service,"get_pdf_bytes",return_value=pdf()),patch("reports.service.upload_report_pdf",return_value="r2://reports/copy.pdf"):
            copy=service.create_scan2(original,created_by=self.user.id)
        self.assertEqual(copy.registration_number,"ABC-123-Inspection Report 2")
        self.assertEqual(original.url,"r2://reports/original.pdf")
        self.assertEqual(copy.form_data["photo"],original.form_data["photo"])

    def test_copy_pair_is_complete_even_across_page_boundary(self):
        original=InspectionReport(registration_number="ABC-123",url="r2://reports/one.pdf",status="checked")
        copy=InspectionReport(registration_number="ABC-123-Inspection Report 2",url="r2://reports/two.pdf")
        self.db.add_all([original,copy]);self.db.commit()
        pairs=ReportRepository(self.db).list_with_copies("ABC",limit=1)
        self.assertEqual(len(pairs),1)
        self.assertEqual(pairs[0][0].id,original.id)
        self.assertEqual(pairs[0][1].id,copy.id)
        cookie=self.login()
        status,body,_=self.request("/reports/copies",method="GET",cookie=cookie)
        self.assertEqual(status,200)
        self.assertEqual(body[0]["copy"]["id"],str(copy.id))

    def test_pdf_images_only_include_report_attachments(self):
        report=InspectionReport(created_by=self.user.id,registration_number="ABC-123",
                                url="r2://reports/report.pdf",
                                form_data={"front":["r2://reports/form-attachments/front.jpg"]})
        self.db.add(report);self.db.commit()
        cookie=self.login()
        payload={"report_id":str(report.id),"refs":["r2://reports/form-attachments/front.jpg"]}
        with patch("reports.router.get_form_attachment_image",return_value=("image/jpeg",b"photo")) as read_image:
            status,body,_=self.request("/reports/pdf-images",payload,cookie=cookie)
            self.assertEqual(status,200)
            self.assertEqual(body["images"],["data:image/jpeg;base64,cGhvdG8="])
            read_image.assert_called_once_with("r2://reports/form-attachments/front.jpg")
        payload["refs"]=["r2://reports/form-attachments/other.jpg"]
        with patch("reports.router.get_form_attachment_image") as read_image:
            self.assertEqual(self.request("/reports/pdf-images",payload,cookie=cookie)[0],403)
            read_image.assert_not_called()

    def test_chunked_request_body_is_bounded(self):
        app=FastAPI();app.add_middleware(BodySizeLimitMiddleware,max_bytes=10)
        @app.post("/body")
        async def body(req:Request): return {"length":len(await req.body())}
        status,_,_=asyncio.run(request(app,"/body",chunks=[b"123456",b"789012"]))
        self.assertEqual(status,413)
    def test_legacy_static_uploads_are_not_mounted(self):
        self.assertFalse(any(getattr(route,"path",None)=="/uploads" for route in main.app.routes))

if __name__=="__main__": unittest.main()
