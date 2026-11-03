#!/usr/bin/env node
/**
 * 小程序 API 冒烟：覆盖 C 端 / B 端小程序实际调用的接口。
 * 用法：node scripts/e2e-mini-smoke.mjs
 * 环境：BASE=http://127.0.0.1/api/v1（可覆盖）
 */
const BASE = (process.env.BASE || 'http://127.0.0.1/api/v1').replace(/\/$/, '');
const PASSWORD = 'Test@123456';

const results = [];
let failed = 0;

function ok(name, detail = '') {
  results.push({ name, ok: true, detail });
  console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`);
}
function bad(name, detail = '') {
  failed += 1;
  results.push({ name, ok: false, detail });
  console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
}

async function api(method, path, { token, body, expectStatus, headers: extraHeaders } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (expectStatus != null && res.status !== expectStatus) {
    const err = new Error(`HTTP ${res.status} expect ${expectStatus}: ${text.slice(0, 240)}`);
    err.status = res.status;
    err.json = json;
    throw err;
  }
  if (expectStatus == null && (res.status < 200 || res.status >= 300)) {
    const err = new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
    err.status = res.status;
    err.json = json;
    throw err;
  }
  return { status: res.status, json, data: json?.data };
}

async function step(name, fn) {
  try {
    const detail = await fn();
    ok(name, typeof detail === 'string' ? detail : '');
  } catch (e) {
    bad(name, e.message || String(e));
  }
}

console.log(`\n===== mini smoke @ ${BASE} =====\n`);

await step('健康检查', async () => {
  const { data } = await api('GET', '/health');
  if (data?.status !== 'ok') throw new Error(JSON.stringify(data));
  return data.timestamp || 'ok';
});

let memberToken = '';
let memberUserId = 0;
let merchantToken = '';
let merchantStoreId = null;
let merchantId = 0;
let issueTemplateId = 0;
let couponCode = '';
let deskUserId = 0;
let memberTicket = '';
let invitedUserId = 0;

console.log('\n--- C 端（会员）---');
await step('微信 mock 登录', async () => {
  const code = `mini_smoke_${Date.now()}`;
  const { data } = await api('POST', '/auth/user-login', { body: { code } });
  if (!data?.accessToken) throw new Error('无 accessToken');
  memberToken = data.accessToken;
  memberUserId = data.user?.id;
  return `userId=${memberUserId}`;
});

await step('mini/bootstrap 会员', async () => {
  const { data } = await api('GET', '/mini/bootstrap', { token: memberToken });
  if (data?.role !== 'member') throw new Error(`role=${data?.role}`);
  return `tabs=${(data.tabs || []).join(',') || '-'}`;
});

await step('邀请归因：带邀请码注册新会员', async () => {
  const code = `mini_invite_${Date.now()}`;
  const { data } = await api('POST', '/auth/user-login', {
    body: { code, inviterCode: `U${memberUserId}` },
  });
  if (!data?.accessToken) throw new Error('无 accessToken');
  invitedUserId = data.user?.id;
  if (!invitedUserId) throw new Error('响应无 user.id');
  return `invited=${invitedUserId} by=${memberUserId}`;
});

await step('mini/member-qr 签发票据', async () => {
  const { data } = await api('GET', '/mini/member-qr', { token: memberToken });
  if (!data?.ticket) throw new Error('无 ticket');
  memberTicket = data.ticket;
  return `有效期至 ${data.expiresAt}`;
});

await step('h5/me', async () => {
  const { data } = await api('GET', '/h5/me', { token: memberToken });
  return data?.nickname || `id=${data?.id}`;
});

await step('h5/points/account', async () => {
  const { data } = await api('GET', '/h5/points/account', { token: memberToken });
  return `available=${data?.summary?.available ?? data?.account?.balance ?? '?'}`;
});

await step('h5/my/coupons', async () => {
  const { data } = await api('GET', '/h5/my/coupons?status=UNUSED&page=1&pageSize=10', {
    token: memberToken,
  });
  return `total=${data?.total ?? 0}`;
});

await step('h5/coupon-templates 商城', async () => {
  const { data } = await api('GET', '/h5/coupon-templates?page=1&pageSize=10', {
    token: memberToken,
  });
  return `total=${data?.total ?? 0}`;
});

await step('h5/points/transactions', async () => {
  const { data } = await api('GET', '/h5/points/transactions?page=1&pageSize=10', {
    token: memberToken,
  });
  return `total=${data?.total ?? 0}`;
});

await step('mini/places', async () => {
  const { data } = await api('GET', '/mini/places', { token: memberToken });
  return `places=${data?.places?.length ?? 0}`;
});

await step('mini/alliances', async () => {
  const { data } = await api('GET', '/mini/alliances', { token: memberToken });
  return `alliances=${data?.alliances?.length ?? data?.total ?? 0}`;
});

await step('mini/galaxy/public', async () => {
  const alliances = await api('GET', '/mini/alliances', { token: memberToken });
  const first = alliances.data?.alliances?.[0];
  const mid = first?.id || first?.merchants?.[0]?.id;
  if (!mid) throw new Error('无联盟可打开星系');
  const { data } = await api('GET', `/mini/galaxy/public?merchantId=${mid}`, {
    token: memberToken,
  });
  return `planets=${data?.planets?.length ?? 0} focus=${data?.focusId ?? '-'}`;
});

console.log('\n--- B 端（商家 admin）---');
await step('商家账号登录 admin', async () => {
  const { data } = await api('POST', '/auth/login', {
    body: { username: 'admin', password: PASSWORD },
  });
  if (!data?.accessToken) throw new Error('无 accessToken');
  if (data.mustChangePassword) throw new Error('mustChangePassword=true，小程序会被拦');
  merchantToken = data.accessToken;
  merchantId = data.user?.merchantId;
  merchantStoreId = data.user?.storeId ?? null;
  return `merchantId=${merchantId} storeId=${merchantStoreId ?? '-'}`;
});

await step('mini/bootstrap 商家', async () => {
  const { data } = await api('GET', '/mini/bootstrap', { token: merchantToken });
  if (data?.role !== 'merchant') throw new Error(`role=${data?.role}`);
  return `${data.merchant?.name || ''} tabs=${(data.tabs || []).join(',')}`;
});

await step('mini/member-desk 票据解析', async () => {
  const { data } = await api('GET', `/mini/member-desk?ticket=${encodeURIComponent(memberTicket)}`, {
    token: merchantToken,
  });
  if (data?.member?.userId !== memberUserId) {
    throw new Error(`票据解出 userId=${data?.member?.userId}，期望 ${memberUserId}`);
  }
  return `member=${data?.member?.name || '-'}`;
});

await step('mini/member-desk 伪造票据被拒', async () => {
  const { status, data } = await api('GET', '/mini/member-desk?ticket=forged-ticket', {
    token: merchantToken,
    expectStatus: 401,
  });
  if (data?.reasonCode !== 'MEMBER_QR_EXPIRED') {
    throw new Error(`HTTP ${status} reasonCode=${data?.reasonCode}，期望 MEMBER_QR_EXPIRED`);
  }
  return `reasonCode=${data.reasonCode}`;
});

await step('mini/workbench', async () => {
  const { data } = await api('GET', '/mini/workbench', { token: merchantToken });
  merchantId = data?.merchantId || merchantId;
  merchantStoreId = data?.storeId ?? merchantStoreId;
  return `${data?.merchantName} today.redeem=${data?.today?.redemptions}`;
});

await step('邀请归因落库（用户列表带邀请人）', async () => {
  const { data } = await api('GET', '/users?page=1&pageSize=100', { token: merchantToken });
  const row = (data?.list || []).find((u) => u.id === invitedUserId);
  if (!row) throw new Error(`列表里找不到受邀用户 ${invitedUserId}`);
  if (row.inviterId !== memberUserId) {
    throw new Error(`inviterId=${row.inviterId}，期望 ${memberUserId}`);
  }
  return `inviterName=${row.inviterName || '-'}`;
});

await step('入驻申请带邀请码', async () => {
  // 公开接口同 IP 每小时 3 次；用独立伪造 IP，避免重复回归撞 429（同 tmp-s1 的做法）
  const fakeIp = `203.0.113.${(Date.now() % 200) + 1}`;
  const lic = `MINI-INVITE-${Date.now()}`;
  const { data } = await api('POST', '/merchants/applications', {
    headers: { 'X-Forwarded-For': fakeIp },
    body: {
      name: `小程序邀请入驻店${Date.now()}`.slice(0, 100),
      contactName: '邀测联系人',
      contactPhone: '13900000099',
      licenseNo: lic,
      city: '上海市',
      inviteCode: `SM${merchantId}`,
    },
  });
  const appId = data?.id;
  if (!appId) throw new Error('申请响应无 id');
  const { data: list } = await api('GET', '/merchants/applications?status=PENDING&page=1&pageSize=50', {
    token: merchantToken,
  });
  const row = (list?.list || []).find((a) => a.id === appId);
  if (!row) throw new Error('申请列表找不到刚提交的记录');
  if (row.inviter?.id !== merchantId) {
    throw new Error(`邀请方=${row.inviter?.id ?? '空'}，期望 ${merchantId}`);
  }
  return `inviter=${row.inviter?.name}`;
});

await step('mini/finance/checkup', async () => {
  const { data } = await api('GET', '/mini/finance/checkup', { token: merchantToken });
  return `bound=${data?.bound} score=${data?.score ?? '-'}`;
});

await step('mini/issue-options', async () => {
  const { data } = await api('GET', '/mini/issue-options', { token: merchantToken });
  return `type=${data?.merchantType} merchants=${data?.merchants?.length ?? 0}`;
});

await step('coupon-templates 列表', async () => {
  const { data } = await api('GET', '/coupon-templates?page=1&pageSize=50', {
    token: merchantToken,
  });
  const list = data?.list || [];
  const hit = list.find((t) => t.status === 'ENABLED' || t.status === 'ACTIVE') || list[0];
  issueTemplateId = hit?.id || 0;
  return `total=${data?.total ?? list.length} pick=${issueTemplateId || '-'}`;
});

await step('发券给会员', async () => {
  if (!issueTemplateId) throw new Error('无可用模板');
  const { data } = await api('POST', '/coupon-instances/issue', {
    token: merchantToken,
    body: {
      templateId: issueTemplateId,
      userId: memberUserId,
      quantity: 1,
      requestId: `msi${Date.now()}`.slice(0, 32),
    },
  });
  const inst = data?.issued?.[0] || data?.instances?.[0] || data?.list?.[0] || data;
  couponCode = inst?.code || data?.code || '';
  const id = inst?.id || data?.id || data?.couponInstanceId;
  if (!couponCode && !id) throw new Error(`发券响应无券码: ${JSON.stringify(data).slice(0, 200)}`);
  return `code=${couponCode || '-'} id=${id || '-'} qty=${data?.quantity ?? 1}`;
});

await step('mini/member-desk', async () => {
  const { data } = await api('GET', `/mini/member-desk?userId=${memberUserId}`, {
    token: merchantToken,
  });
  deskUserId = data?.member?.userId;
  return `coupons=${data?.coupons?.length ?? 0} exch=${data?.exchangeTemplates?.length ?? 0} pts=${data?.pointsAvailable ?? 0}`;
});

await step('录单发积分', async () => {
  const orderNo = `MINI-SMOKE-${Date.now()}`;
  const order = await api('POST', '/orders', {
    token: merchantToken,
    body: {
      orderNo,
      userId: memberUserId,
      ...(merchantStoreId ? { storeId: merchantStoreId } : {}),
      totalAmount: 88,
      payAmount: 88,
      source: 'APPLET',
    },
  });
  const orderId = order.data?.order?.id || order.data?.id;
  const earn = await api('POST', '/points/earn', {
    token: merchantToken,
    body: {
      allianceId: 1,
      userId: memberUserId,
      amount: 88,
      ...(orderId ? { orderId } : {}),
      requestId: `mse${Date.now()}`.slice(0, 32),
      ...(merchantStoreId ? { storeId: merchantStoreId } : {}),
      remark: '小程序冒烟录单',
    },
  });
  return `orderId=${orderId || '-'} points=${earn.data?.points ?? earn.data?.earned}`;
});

if (couponCode) {
  await step('核销预览 + 核销', async () => {
    const verify = await api('POST', '/redemptions/verify', {
      token: merchantToken,
      body: {
        code: couponCode,
        ...(merchantStoreId ? { storeId: merchantStoreId } : {}),
        orderAmount: 100,
      },
    });
    if (verify.data?.redeemable === false) {
      throw new Error(`不可核销: ${JSON.stringify(verify.data).slice(0, 160)}`);
    }
    const redeem = await api('POST', '/redemptions', {
      token: merchantToken,
      body: {
        code: couponCode,
        orderAmount: 100,
        orderNo: `MINI-RD-${Date.now()}`,
        requestId: `rd${Date.now()}`.slice(0, 32),
        ...(merchantStoreId ? { storeId: merchantStoreId } : {}),
        channel: 'SCAN',
        orderSource: 'APPLET',
      },
    });
    return `redeemId=${redeem.data?.id} face=${verify.data?.coupon?.faceValue}`;
  });

  await step('核销幂等：同 requestId 重试返回首次结果', async () => {
    // 先发一张新券，保证是可核销状态
    const issue = await api('POST', '/coupon-instances/issue', {
      token: merchantToken,
      body: {
        templateId: issueTemplateId,
        userId: memberUserId,
        quantity: 1,
        requestId: `msi2${Date.now()}`.slice(0, 32),
      },
    });
    const inst = issue.data?.issued?.[0] || issue.data?.instances?.[0] || issue.data?.list?.[0] || issue.data;
    const freshCode = inst?.code || issue.data?.code || '';
    if (!freshCode) throw new Error('补发券响应无券码');

    const key = `rd${Date.now()}`.slice(0, 32);
    const body = {
      code: freshCode,
      orderAmount: 100,
      requestId: key,
      ...(merchantStoreId ? { storeId: merchantStoreId } : {}),
      channel: 'SCAN',
      orderSource: 'APPLET',
    };
    const first = await api('POST', '/redemptions', {
      token: merchantToken,
      body: { ...body, orderNo: `MINI-IDEM-${Date.now()}` },
    });
    const firstId = first.data?.id;
    if (!firstId) throw new Error('首次核销无 id');

    // 同键重试（换了个 orderNo）：必须 200 回放首次结果，而不是 409「券已使用」
    const replay = await api('POST', '/redemptions', {
      token: merchantToken,
      body: { ...body, orderNo: `MINI-IDEM-${Date.now()}` },
    });
    if (replay.data?.idempotent !== true) {
      throw new Error(`重试未走幂等重放: ${JSON.stringify(replay.data).slice(0, 160)}`);
    }
    if (replay.data?.id !== firstId) {
      throw new Error(`重放结果 id=${replay.data?.id}，首次 id=${firstId}`);
    }
    return `redeemId=${firstId} 重放一致`;
  });
} else {
  bad('核销预览 + 核销', '跳过：未拿到券码');
}

console.log('\n--- 附属商家 sub01 ---');
await step('sub01 登录 + bootstrap', async () => {
  const { data } = await api('POST', '/auth/login', {
    body: { username: 'sub01', password: PASSWORD },
  });
  const boot = await api('GET', '/mini/bootstrap', { token: data.accessToken });
  if (boot.data?.role !== 'merchant') throw new Error(`role=${boot.data?.role}`);
  const opts = await api('GET', '/mini/issue-options', { token: data.accessToken });
  return `onlyMain=${opts.data?.onlyMainCoupons} merchants=${opts.data?.merchants?.length ?? 0}`;
});

await step('clerk01 登录 + workbench', async () => {
  const { data } = await api('POST', '/auth/login', {
    body: { username: 'clerk01', password: PASSWORD },
  });
  const wb = await api('GET', '/mini/workbench', { token: data.accessToken });
  return `${wb.data?.storeName || wb.data?.merchantName}`;
});

console.log('\n===== 汇总 =====');
console.log(`通过 ${results.filter((r) => r.ok).length} / ${results.length}，失败 ${failed}`);
if (failed) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}: ${r.detail}`);
  process.exit(1);
}
console.log('小程序后端链路冒烟通过');
