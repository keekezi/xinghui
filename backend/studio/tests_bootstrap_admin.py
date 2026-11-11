import io
import os
from unittest.mock import patch
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase
from studio.billing import grant_credits
from studio.models import CreditLedger, CreditLot, Order, ProviderSetting, Tenant, Wallet

class ProductionAdminBootstrapTests(TestCase):
    def setUp(self):
        ProviderSetting.objects.create(pk=1)

    def run_bootstrap(self, **kwargs):
        with patch.dict(os.environ, {"XINGHUI_BOOTSTRAP_PASSWORD": "Strong-Production-Only-Test-2026"}):
            call_command("bootstrap_admin", email="owner@example.test", credits=100000, stdout=io.StringIO(), **kwargs)

    def test_initial_credit_has_one_ledger_and_no_cash_order(self):
        self.run_bootstrap()
        user = get_user_model().objects.get(username="owner@example.test")
        tenant = Tenant.objects.get(owner=user)
        wallet = Wallet.objects.get(tenant=tenant)
        self.assertTrue(user.is_staff)
        self.assertEqual((wallet.available, wallet.reserved, wallet.consumed), (100000, 0, 0))
        self.assertEqual(tenant.members.get(user=user).role, "owner")
        lot = CreditLot.objects.get(tenant=tenant)
        self.assertEqual(lot.paid_cents, 0)
        self.assertEqual(lot.recognized_revenue_cents, 0)
        self.assertEqual(lot.kind, "compensation")
        self.assertEqual(CreditLedger.objects.filter(tenant=tenant).count(), 1)
        self.assertFalse(Order.objects.exists())

    def test_repeat_does_not_reset_password_or_grant_twice(self):
        self.run_bootstrap()
        user = get_user_model().objects.get(username="owner@example.test")
        password_hash = user.password
        with patch.dict(os.environ, {"XINGHUI_BOOTSTRAP_PASSWORD": "A-Different-Password-Not-Applied"}):
            call_command("bootstrap_admin", email=user.username, credits=100000, stdout=io.StringIO())
        user.refresh_from_db()
        self.assertEqual(user.password, password_hash)
        self.assertEqual(Tenant.objects.count(), 1)
        self.assertEqual(CreditLedger.objects.count(), 1)
        self.assertEqual(Wallet.objects.get().available, 100000)

    def test_existing_customer_cannot_be_promoted_by_bootstrap(self):
        user = get_user_model().objects.create_user("owner@example.test", password="Existing-Customer-2026")
        with self.assertRaises(CommandError):
            self.run_bootstrap()
        user.refresh_from_db()
        self.assertFalse(user.is_staff)
        self.assertFalse(Tenant.objects.exists())

    def test_renamed_workspace_is_reused_without_another_grant(self):
        self.run_bootstrap()
        tenant = Tenant.objects.get()
        tenant.name = "后台改名后的管理员工作室"
        tenant.save(update_fields=["name"])
        self.run_bootstrap(workspace_name="星绘平台管理工作室")
        self.assertEqual(Tenant.objects.count(), 1)
        tenant.refresh_from_db()
        self.assertEqual(tenant.name, "后台改名后的管理员工作室")
        self.assertEqual(CreditLedger.objects.count(), 1)
        self.assertEqual(Wallet.objects.get(tenant=tenant).available, 100000)

    def test_original_tenant_event_is_reused_after_rename(self):
        user = get_user_model().objects.create_user("owner@example.test", password="Existing-Admin-2026", is_staff=True)
        tenant = Tenant.objects.create(owner=user, name="已改名的初版管理工作室")
        key = f"production-admin-initial-credit:{tenant.pk}"
        grant_credits(tenant, 100000, "compensation", event_key=key, actor=user,
                      note="平台管理员初始化赠送积分；用户授权，不计现金充值收入。")
        self.run_bootstrap()
        self.assertEqual(Tenant.objects.count(), 1)
        self.assertEqual(CreditLedger.objects.count(), 1)
        self.assertEqual(CreditLedger.objects.get().event_key, key)
        self.assertEqual(Wallet.objects.get(tenant=tenant).available, 100000)

    def test_missing_password_leaves_no_account_or_credit(self):
        with patch.dict(os.environ, {"XINGHUI_BOOTSTRAP_PASSWORD": ""}):
            with self.assertRaises(CommandError):
                call_command("bootstrap_admin", email="owner@example.test", stdout=io.StringIO())
        self.assertFalse(get_user_model().objects.exists())
        self.assertFalse(CreditLedger.objects.exists())
