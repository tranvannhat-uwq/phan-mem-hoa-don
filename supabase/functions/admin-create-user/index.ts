import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const authorization = request.headers.get('Authorization');
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ error: 'Supabase function chưa được cấu hình đầy đủ.' }, 500);
  }
  if (!authorization?.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Bạn cần đăng nhập lại.' }, 401);
  }

  try {
    const callerClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await callerClient.auth.getUser();
    if (authError || !authData.user) return jsonResponse({ error: 'Phiên đăng nhập không hợp lệ.' }, 401);

    const { data: callerProfile, error: profileError } = await callerClient
      .from('profiles')
      .select('id,username,display_name,role,is_active')
      .eq('auth_user_id', authData.user.id)
      .single();
    if (profileError || callerProfile?.role !== 'admin' || callerProfile?.is_active !== true) {
      return jsonResponse({ error: 'Chỉ Admin đang hoạt động mới được tạo tài khoản.' }, 403);
    }

    const payload = await request.json();
    const requestedOperation = String(payload?.operation || 'create');
    if (!['create', 'reset_password', 'rename_login'].includes(requestedOperation)) {
      return jsonResponse({ error: 'Thao tác tài khoản không hợp lệ.' }, 400);
    }
    const operation = requestedOperation as 'create' | 'reset_password' | 'rename_login';
    const email = String(payload?.email || '').trim().toLowerCase();
    const password = String(payload?.password || '');
    const displayName = String(payload?.displayName || '').trim();
    const role = String(payload?.role || 'sale');
    const companyId = String(payload?.companyId || 'ABS_NORTH').trim();
    const targetProfileId = String(payload?.profileId || '').trim();

    if (operation !== 'rename_login' && password.length < 8) return jsonResponse({ error: 'Mật khẩu phải có ít nhất 8 ký tự.' }, 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonResponse({ error: 'Email đăng nhập không hợp lệ.' }, 400);

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    if (operation === 'reset_password' || operation === 'rename_login') {
      if (!targetProfileId) return jsonResponse({ error: 'Thiếu hồ sơ nhân viên cần chỉnh sửa.' }, 400);
      const { data: targetProfile, error: targetProfileError } = await adminClient
        .from('profiles')
        .select('id,auth_user_id,username,display_name,is_external,is_active')
        .eq('id', targetProfileId)
        .single();
      if (targetProfileError || !targetProfile) {
        return jsonResponse({ error: targetProfileError?.message || 'Không tìm thấy hồ sơ nhân viên.' }, 404);
      }
      if (targetProfile.is_external || !targetProfile.auth_user_id) {
        return jsonResponse({ error: 'Hồ sơ này chưa được liên kết với tài khoản đăng nhập.' }, 400);
      }
      if (targetProfile.is_active !== true) {
        return jsonResponse({ error: 'Hãy kích hoạt lại tài khoản trước khi chỉnh sửa.' }, 400);
      }

      const previousEmail = String(payload?.previousEmail || '').trim().toLowerCase();
      if ((operation === 'rename_login' || previousEmail) && previousEmail !== targetProfile.username.toLowerCase()) {
        return jsonResponse({ error: 'Tên đăng nhập đã thay đổi. Hãy tải lại trang và thử lại.' }, 409);
      }
      const reset = operation === 'reset_password';
      // The database synchronizes the linked profile inside the Auth transaction.
      // Never send a password, even an empty one, for an email-only change.
      const { data: updatedAuth, error: authUpdateError } = await adminClient.auth.admin.updateUserById(
        targetProfile.auth_user_id,
        reset ? {
          email,
          password,
          email_confirm: true,
          user_metadata: { display_name: displayName || targetProfile.display_name },
        } : { email, email_confirm: true },
      );
      if (authUpdateError || !updatedAuth.user) {
        const duplicate = authUpdateError?.code === 'email_exists' || /already|registered|exists/i.test(authUpdateError?.message || '');
        if (duplicate) return jsonResponse({ error: 'Email đăng nhập đã được tài khoản khác sử dụng.' }, 409);
        return jsonResponse({ error: reset ? 'Không thể cấp lại mật khẩu. Hãy kiểm tra email và mật khẩu mới.' : 'Không thể đổi tên đăng nhập. Hãy kiểm tra email mới có hợp lệ và chưa bị trùng.' }, 400);
      }
      if (updatedAuth.user.email?.toLowerCase() !== email || updatedAuth.user.id !== targetProfile.auth_user_id) {
        return jsonResponse({ error: 'Chưa xác nhận được tên đăng nhập mới. Hãy tải lại trang để kiểm tra.' }, 409);
      }

      // Record the sensitive operation without recording the password itself.
      const action = reset ? 'reset_employee_password' : 'rename_employee_login';
      const { error: auditError } = await adminClient.from('activity_logs').insert({
        operation_key: `${action}:${crypto.randomUUID()}`,
        actor_id: authData.user.id,
        actor_profile_id: callerProfile.id,
        actor_username: callerProfile.username,
        actor_name: callerProfile.display_name || callerProfile.username || 'Admin',
        actor_role: callerProfile.role,
        action,
        module: 'employees',
        target_type: 'employee',
        target_id: targetProfile.id,
        target_name: targetProfile.display_name || targetProfile.username,
        description: `${action}:${targetProfile.id}`,
        changes: {},
        metadata: {
          source: 'admin-create-user',
          password_reset: reset,
          login_email_synchronized: true,
        },
      });
      if (auditError) console.error('Login update audit failed:', auditError.message);

      return jsonResponse({
        user: { id: updatedAuth.user.id, email: updatedAuth.user.email },
        profile: { ...targetProfile, username: email },
        password_reset: reset,
      });
    }

    if (!displayName) return jsonResponse({ error: 'Tên hiển thị là bắt buộc.' }, 400);
    if (!['admin', 'accounting', 'sale'].includes(role)) return jsonResponse({ error: 'Vai trò không hợp lệ.' }, 400);
    if (!companyId) return jsonResponse({ error: 'Công ty trực thuộc là bắt buộc.' }, 400);

    const { data: matchingProfiles, error: matchingError } = await adminClient
      .from('profiles')
      .select('id,auth_user_id,username,display_name,role,company_id,is_external,is_active')
      .ilike('username', email)
      .limit(2);
    if (matchingError) return jsonResponse({ error: matchingError.message }, 500);

    const existingProfile = matchingProfiles?.[0] || null;
    if (existingProfile?.is_active === true) {
      return jsonResponse({ error: 'Tên đăng nhập đã tồn tại trong hệ thống.' }, 409);
    }

    if (existingProfile) {
      let authUser;
      let createdAuthForLegacyProfile = false;

      if (existingProfile.auth_user_id) {
        const { data: updatedAuth, error: authUpdateError } = await adminClient.auth.admin.updateUserById(
          existingProfile.auth_user_id,
          {
            email,
            password,
            email_confirm: true,
            user_metadata: { display_name: displayName },
          },
        );
        if (authUpdateError || !updatedAuth.user) {
          return jsonResponse({ error: authUpdateError?.message || 'Không thể kích hoạt lại Auth user.' }, 400);
        }
        authUser = updatedAuth.user;
      } else {
        const { data: listedAuth, error: listAuthError } = await adminClient.auth.admin.listUsers({
          page: 1,
          perPage: 1000,
        });
        if (listAuthError) return jsonResponse({ error: listAuthError.message }, 500);

        const existingAuth = listedAuth.users.find((user) => user.email?.toLowerCase() === email) || null;
        if (existingAuth) {
          const { data: linkedProfiles, error: linkedProfileError } = await adminClient
            .from('profiles')
            .select('id')
            .eq('auth_user_id', existingAuth.id)
            .limit(1);
          if (linkedProfileError) return jsonResponse({ error: linkedProfileError.message }, 500);
          if (linkedProfiles?.length) {
            return jsonResponse({
              error: 'Email này đã liên kết với một hồ sơ khác trong Supabase Auth.',
            }, 409);
          }

          const { data: updatedAuth, error: authUpdateError } = await adminClient.auth.admin.updateUserById(
            existingAuth.id,
            {
              email,
              password,
              email_confirm: true,
              user_metadata: { display_name: displayName },
            },
          );
          if (authUpdateError || !updatedAuth.user) {
            return jsonResponse({ error: authUpdateError?.message || 'Không thể liên kết Auth user cũ.' }, 400);
          }
          authUser = updatedAuth.user;
        } else {
          const { data: createdAuth, error: createAuthError } = await adminClient.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            user_metadata: { display_name: displayName },
          });
          if (createAuthError || !createdAuth.user) {
            return jsonResponse({ error: createAuthError?.message || 'Không thể tạo Auth user cho tài khoản cũ.' }, 400);
          }
          authUser = createdAuth.user;
          createdAuthForLegacyProfile = true;

          // The auth trigger creates a temporary profile. Remove only that new row,
          // then link Auth to the original profile so its business history is retained.
          const { error: temporaryProfileError } = await adminClient
            .from('profiles')
            .delete()
            .eq('auth_user_id', authUser.id)
            .neq('id', existingProfile.id);
          if (temporaryProfileError) {
            await adminClient.auth.admin.deleteUser(authUser.id);
            return jsonResponse({ error: 'Không thể chuẩn bị hồ sơ cũ để liên kết Supabase Auth.' }, 500);
          }
        }
      }

      const { data: reactivatedProfile, error: reactivateError } = await adminClient
        .from('profiles')
        .update({
          auth_user_id: authUser.id,
          username: email,
          display_name: displayName,
          role,
          company_id: companyId,
          is_external: false,
          is_active: true,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existingProfile.id)
        .select('id,auth_user_id,username,display_name,role,company_id,is_external,is_active')
        .single();
      if (reactivateError || !reactivatedProfile) {
        if (createdAuthForLegacyProfile) await adminClient.auth.admin.deleteUser(authUser.id);
        return jsonResponse({ error: reactivateError?.message || 'Không thể kích hoạt lại profile.' }, 500);
      }

      return jsonResponse({
        user: { id: authUser.id, email: authUser.email },
        profile: reactivatedProfile,
        reactivated: true,
      });
    }

    const { data: created, error: createError } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { display_name: displayName },
    });
    if (createError || !created.user) {
      const duplicate = /already|registered|exists/i.test(createError?.message || '');
      return jsonResponse({
        error: duplicate ? 'Email đăng nhập đã tồn tại trong Supabase Auth.' : (createError?.message || 'Không thể tạo Auth user.'),
      }, duplicate ? 409 : 400);
    }

    const { data: profile, error: updateError } = await adminClient
      .from('profiles')
      .update({
        username: email,
        display_name: displayName,
        role,
        company_id: companyId,
        is_external: false,
        is_active: true,
        updated_at: new Date().toISOString(),
      })
      .eq('auth_user_id', created.user.id)
      .select('id,auth_user_id,username,display_name,role,company_id,is_external,is_active')
      .single();

    if (updateError || !profile) {
      await adminClient.auth.admin.deleteUser(created.user.id);
      return jsonResponse({ error: updateError?.message || 'Không thể tạo profile; Auth user đã được hoàn tác.' }, 500);
    }

    return jsonResponse({ user: { id: created.user.id, email: created.user.email }, profile }, 201);
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : 'Lỗi không xác định.' }, 500);
  }
});
