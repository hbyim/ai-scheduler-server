"""
AI 일정관리 — Netlify Serverless Function
Flask 없이 순수 Python으로 모든 API 라우트 처리
"""
import os, uuid, json, re
from datetime import date as date_type, datetime, timezone, timedelta
from zoneinfo import ZoneInfo

import requests as req
from caldav import DAVClient
from icalendar import Calendar, Event
from google.oauth2.credentials import Credentials
from google.auth.transport.requests import Request as GoogleRequest
from google_auth_oauthlib.flow import Flow

# ─── 상수 ──────────────────────────────────────────────────────────────────────
TABLE       = 'events'
GCAL_SCOPES = ['https://www.googleapis.com/auth/calendar']
GCAL_API    = 'https://www.googleapis.com/calendar/v3'
TIMEZONE    = 'Asia/Seoul'
LOCAL_TZ    = ZoneInfo(TIMEZONE)

CORS_HEADERS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
}

# ─── 응답 헬퍼 ─────────────────────────────────────────────────────────────────
def ok(data, status=200):
    return {
        'statusCode': status,
        'headers': CORS_HEADERS,
        'body': json.dumps(data, ensure_ascii=False),
    }

def err(msg, status=500):
    return ok({'error': msg}, status)

def html_resp(content):
    return {
        'statusCode': 200,
        'headers': {'Content-Type': 'text/html; charset=utf-8'},
        'body': content,
    }

# ─── Supabase 헬퍼 ─────────────────────────────────────────────────────────────
def get_config():
    url = os.environ.get('SUPABASE_URL', '').rstrip('/')
    key = os.environ.get('SUPABASE_KEY', '')
    return url, key

def sb_headers(key):
    return {
        'apikey':        key,
        'Authorization': f'Bearer {key}',
        'Content-Type':  'application/json',
        'Prefer':        'return=representation',
    }

def sb_url(url, suffix=''):
    return f'{url}/rest/v1/{TABLE}{suffix}'

def check_config():
    url, key = get_config()
    if not url or not key:
        return False, None, None, 'SUPABASE_URL 또는 SUPABASE_KEY 환경변수가 설정되지 않았습니다.'
    return True, url, key, 'ok'

def to_db(e):
    row = {
        'id':       e.get('id'),
        'title':    e.get('title'),
        'date':     e.get('date'),
        'time':     e.get('time'),
        'end_time': e.get('endTime'),
        'location': e.get('location'),
        'note':     e.get('note'),
        'priority': e.get('priority', 'mid'),
    }
    # 기간 일정 종료일 (end_date 컬럼). 프론트가 값을 보낼 때만 기록한다.
    if 'endDate' in e:
        row['end_date'] = e.get('endDate') or None
    return row

def to_front(e):
    return {
        'id':       e.get('id'),
        'title':    e.get('title'),
        'date':     e.get('date'),
        'time':     e.get('time'),
        'endTime':  e.get('end_time'),
        'endDate':  e.get('end_date'),
        'location': e.get('location'),
        'note':     e.get('note'),
        'priority': e.get('priority', 'mid'),
        'completed': bool(e.get('completed')),
    }

# ─── Supabase settings (key-value) ────────────────────────────────────────────
def sb_setting_get(key_name):
    url, key = get_config()
    if not url: return None
    r = req.get(
        f'{url}/rest/v1/settings?key=eq.{key_name}&select=value',
        headers=sb_headers(key), timeout=5
    )
    if not r.ok or not r.json(): return None
    try: return r.json()[0]['value']
    except: return None

def sb_setting_set(key_name, value):
    url, key = get_config()
    if not url: return
    req.post(
        f'{url}/rest/v1/settings',
        headers={**sb_headers(key), 'Prefer': 'resolution=merge-duplicates'},
        json={'key': key_name, 'value': value}, timeout=5
    )

def sb_setting_del(key_name):
    url, key = get_config()
    if not url: return
    req.delete(f'{url}/rest/v1/settings?key=eq.{key_name}',
               headers=sb_headers(key), timeout=5)

# ─── Google OAuth 헬퍼 ─────────────────────────────────────────────────────────
def make_oauth_flow():
    client_config = {
        'web': {
            'client_id':     os.environ.get('GOOGLE_CLIENT_ID', ''),
            'client_secret': os.environ.get('GOOGLE_CLIENT_SECRET', ''),
            'auth_uri':      'https://accounts.google.com/o/oauth2/auth',
            'token_uri':     'https://oauth2.googleapis.com/token',
            'redirect_uris': [os.environ.get('GOOGLE_REDIRECT_URI', '')],
        }
    }
    return Flow.from_client_config(
        client_config, scopes=GCAL_SCOPES,
        redirect_uri=os.environ.get('GOOGLE_REDIRECT_URI', '')
    )

def get_gcal_creds():
    raw = sb_setting_get('google_tokens')
    if not raw: return None
    try: tokens = json.loads(raw)
    except: return None
    return Credentials(
        token=tokens.get('access_token'),
        refresh_token=tokens.get('refresh_token'),
        token_uri='https://oauth2.googleapis.com/token',
        client_id=os.environ.get('GOOGLE_CLIENT_ID'),
        client_secret=os.environ.get('GOOGLE_CLIENT_SECRET'),
        scopes=GCAL_SCOPES
    )

def save_gcal_creds(creds):
    sb_setting_set('google_tokens', json.dumps({
        'access_token':  creds.token,
        'refresh_token': creds.refresh_token,
    }))

def gcal_req(method, path, creds, **kwargs):
    if creds.expired and creds.refresh_token:
        creds.refresh(GoogleRequest())
        save_gcal_creds(creds)
    headers = {
        'Authorization': f'Bearer {creds.token}',
        'Content-Type':  'application/json',
    }
    return getattr(req, method)(f'{GCAL_API}{path}', headers=headers, timeout=15, **kwargs)

# ─── Google Calendar 변환 ──────────────────────────────────────────────────────
def gcal_to_app(ev):
    start = ev.get('start', {})
    end   = ev.get('end', {})
    if 'dateTime' in start:
        dt_str = re.sub(r'[+-]\d{2}:\d{2}$', '', start['dateTime'])
        dt   = datetime.fromisoformat(dt_str)
        date = dt.strftime('%Y-%m-%d')
        time = dt.strftime('%H:%M')
    else:
        date = start.get('date', '')
        time = None
    end_date = None
    if 'dateTime' in end:
        et_str = re.sub(r'[+-]\d{2}:\d{2}$', '', end['dateTime'])
        et       = datetime.fromisoformat(et_str)
        end_time = et.strftime('%H:%M')
        end_date = et.strftime('%Y-%m-%d')
    else:
        end_time = None
        if end.get('date'):
            # 종일 일정의 end.date는 다음 날(배타적)이므로 하루를 뺀다.
            end_date = (datetime.strptime(end['date'], '%Y-%m-%d')
                        - timedelta(days=1)).strftime('%Y-%m-%d')
    if not end_date or end_date <= date:
        end_date = None
    return {
        'id':       'gcal_' + ev['id'],
        'gcalId':   ev['id'],
        'title':    ev.get('summary', '(제목 없음)'),
        'date':     date,
        'time':     time,
        'endTime':  end_time,
        'endDate':  end_date,
        'location': ev.get('location') or None,
        'note':     ev.get('description') or None,
        'priority': 'mid',
        'source':   'gcal',
    }

def app_to_gcal(data):
    date     = data.get('date', '')
    time     = data.get('time')
    end_time = data.get('endTime')
    end_date = data.get('endDate') or date
    if end_date < date:
        end_date = date
    if time:
        start = {'dateTime': f'{date}T{time}:00', 'timeZone': TIMEZONE}
        if end_time:
            st = datetime.strptime(f'{date}T{time}', '%Y-%m-%dT%H:%M')
            et = datetime.strptime(f'{end_date}T{end_time}', '%Y-%m-%dT%H:%M')
            if et <= st:
                et += timedelta(days=1)
            end = {'dateTime': et.strftime('%Y-%m-%dT%H:%M:00'), 'timeZone': TIMEZONE}
        else:
            dt  = datetime.strptime(f'{end_date}T{time}', '%Y-%m-%dT%H:%M')
            if end_date == date:
                dt += timedelta(hours=1)
            end = {'dateTime': dt.strftime('%Y-%m-%dT%H:%M:00'),
                   'timeZone': TIMEZONE}
    else:
        dt    = datetime.strptime(end_date, '%Y-%m-%d')
        start = {'date': date}
        end   = {'date': (dt + timedelta(days=1)).strftime('%Y-%m-%d')}
    return {
        'summary':     data.get('title', ''),
        'location':    data.get('location') or '',
        'description': data.get('note') or '',
        'start': start,
        'end':   end,
    }

# ─── iCloud Calendar (CalDAV) 헬퍼 ────────────────────────────────────────────
def icloud_is_configured():
    return bool(os.environ.get('ICLOUD_EMAIL') and
                os.environ.get('ICLOUD_APP_PASSWORD'))

def get_icloud_calendar():
    if not icloud_is_configured():
        raise RuntimeError('iCloud 환경변수가 설정되지 않았습니다')
    client = DAVClient(
        url=os.environ.get('ICLOUD_CALDAV_URL', 'https://caldav.icloud.com/'),
        username=os.environ['ICLOUD_EMAIL'],
        password=os.environ['ICLOUD_APP_PASSWORD'],
    )
    calendars = client.principal().calendars()
    if not calendars:
        raise RuntimeError('iCloud 캘린더를 찾을 수 없습니다')
    target = os.environ.get('ICLOUD_CALENDAR_NAME', '').strip()
    if target:
        for calendar in calendars:
            if calendar.get_display_name() == target:
                return calendar
        raise RuntimeError(f'iCloud 캘린더 "{target}"을 찾을 수 없습니다')
    return calendars[0]

def _ical_value(component, key, default=''):
    value = component.get(key)
    return str(value) if value is not None else default

def _to_local_datetime(value):
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=LOCAL_TZ)
        return value.astimezone(LOCAL_TZ)
    return value

def ical_event_to_app(component):
    uid = _ical_value(component, 'uid')
    start = component.decoded('dtstart')
    end_prop = component.get('dtend')
    end = component.decoded('dtend') if end_prop is not None else None
    all_day = isinstance(start, date_type) and not isinstance(start, datetime)

    end_date = None
    if all_day:
        event_date = start.strftime('%Y-%m-%d')
        event_time = None
        end_time = None
        if end is not None:
            # 종일 일정의 DTEND는 배타적이므로 하루를 뺀다.
            end_date = (end - timedelta(days=1)).strftime('%Y-%m-%d')
    else:
        local_start = _to_local_datetime(start)
        event_date = local_start.strftime('%Y-%m-%d')
        event_time = local_start.strftime('%H:%M')
        local_end = _to_local_datetime(end) if end else None
        end_time = local_end.strftime('%H:%M') if local_end else None
        end_date = local_end.strftime('%Y-%m-%d') if local_end else None
    if not end_date or end_date <= event_date:
        end_date = None

    return {
        'id':        'icloud_' + uid,
        'icloudId':  uid,
        'title':     _ical_value(component, 'summary', '(제목 없음)'),
        'date':      event_date,
        'time':      event_time,
        'endTime':   end_time,
        'endDate':   end_date,
        'location':  _ical_value(component, 'location') or None,
        'note':      _ical_value(component, 'description') or None,
        'priority':  'mid',
        'source':    'icloud',
    }

def caldav_object_to_app(caldav_event):
    calendar_data = Calendar.from_ical(caldav_event.data)
    return [ical_event_to_app(component)
            for component in calendar_data.walk('VEVENT')]

def app_to_ical(data, uid=None):
    calendar_data = Calendar()
    calendar_data.add('prodid', '-//AI Scheduler//iCloud Calendar//KO')
    calendar_data.add('version', '2.0')
    event = Event()
    event.add('uid', uid or str(uuid.uuid4()))
    event.add('summary', data.get('title', ''))
    if data.get('location'):
        event.add('location', data['location'])
    if data.get('note'):
        event.add('description', data['note'])

    event_date = datetime.strptime(data['date'], '%Y-%m-%d')
    event_time = data.get('time')
    end_time = data.get('endTime')
    end_date_str = data.get('endDate') or data['date']
    if end_date_str < data['date']:
        end_date_str = data['date']
    if event_time:
        start = datetime.strptime(
            f"{data['date']}T{event_time}", '%Y-%m-%dT%H:%M'
        ).replace(tzinfo=LOCAL_TZ)
        if end_time:
            end = datetime.strptime(
                f"{end_date_str}T{end_time}", '%Y-%m-%dT%H:%M'
            ).replace(tzinfo=LOCAL_TZ)
            if end <= start:
                end += timedelta(days=1)
        elif end_date_str != data['date']:
            end = datetime.strptime(
                f"{end_date_str}T{event_time}", '%Y-%m-%dT%H:%M'
            ).replace(tzinfo=LOCAL_TZ)
        else:
            end = start + timedelta(hours=1)
        event.add('dtstart', start)
        event.add('dtend', end)
    else:
        start_date = event_date.date()
        last_date = datetime.strptime(end_date_str, '%Y-%m-%d').date()
        event.add('dtstart', start_date)
        event.add('dtend', last_date + timedelta(days=1))

    event.add('dtstamp', datetime.now(timezone.utc))
    calendar_data.add_component(event)
    return calendar_data.to_ical()

def find_icloud_event(calendar, uid):
    try:
        return calendar.event_by_uid(uid)
    except Exception:
        for event in calendar.events():
            parsed = caldav_object_to_app(event)
            if any(item.get('icloudId') == uid for item in parsed):
                return event
        raise RuntimeError('iCloud 일정을 찾을 수 없습니다')

# ─── 라우트 핸들러 ─────────────────────────────────────────────────────────────
def handle_health():
    ok_flag, url, key, msg = check_config()
    if not ok_flag:
        return err(msg, 503)
    try:
        r = req.get(sb_url(url), headers=sb_headers(key), params={'limit': '1'}, timeout=5)
        if r.ok:
            return ok({'status': 'ok', 'supabase': 'connected'})
        print(f'Supabase error {r.status_code}: {r.text}'); return err('데이터베이스 연결에 실패했습니다.', 503)
    except Exception as e:
        print(f'health check error: {e}'); return err('데이터베이스 연결에 실패했습니다.', 503)

def handle_get_events():
    ok_flag, url, key, msg = check_config()
    if not ok_flag: return err(msg, 503)
    try:
        r = req.get(sb_url(url), headers=sb_headers(key),
                    params={'order': 'date.asc,time.asc'}, timeout=10)
        if not r.ok: print(f'Supabase error {r.status_code}: {r.text}'); return err('데이터베이스 요청에 실패했습니다.', 500)
        return ok([to_front(e) for e in r.json()])
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_create_event(data):
    ok_flag, url, key, msg = check_config()
    if not ok_flag: return err(msg, 503)
    try:
        if not data.get('id'):
            data['id'] = str(uuid.uuid4())[:8]
        db_row = to_db(data)
        r = req.post(sb_url(url), headers=sb_headers(key), json=db_row, timeout=10)
        if not r.ok: print(f'Supabase error {r.status_code}: {r.text}'); return err('데이터베이스 요청에 실패했습니다.', 500)
        rows = r.json()
        return ok(to_front(rows[0] if rows else db_row), 201)
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_update_event(event_id, data):
    ok_flag, url, key, msg = check_config()
    if not ok_flag: return err(msg, 503)
    try:
        data['id'] = event_id
        db_row = to_db(data)
        r = req.patch(sb_url(url, f'?id=eq.{event_id}'),
                      headers=sb_headers(key), json=db_row, timeout=10)
        if not r.ok: print(f'Supabase error {r.status_code}: {r.text}'); return err('데이터베이스 요청에 실패했습니다.', 500)
        rows = r.json()
        return ok(to_front(rows[0] if rows else db_row))
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_delete_event(event_id):
    ok_flag, url, key, msg = check_config()
    if not ok_flag: return err(msg, 503)
    try:
        r = req.delete(sb_url(url, f'?id=eq.{event_id}'),
                       headers=sb_headers(key), timeout=10)
        if not r.ok: print(f'Supabase error {r.status_code}: {r.text}'); return err('데이터베이스 요청에 실패했습니다.', 500)
        return ok({'ok': True})
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_auth_google():
    if not os.environ.get('GOOGLE_CLIENT_ID'):
        return err('GOOGLE_CLIENT_ID가 설정되지 않았습니다', 503)
    try:
        flow = make_oauth_flow()
        auth_url, _ = flow.authorization_url(
            access_type='offline', prompt='consent', include_granted_scopes='true'
        )
        return ok({'url': auth_url})
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_auth_callback(code, error_param):
    if error_param or not code:
        msg = 'google_auth_error'
    else:
        try:
            flow = make_oauth_flow()
            flow.fetch_token(code=code)
            save_gcal_creds(flow.credentials)
            msg = 'google_auth_success'
        except Exception:
            msg = 'google_auth_error'
    return html_resp(
        f'<html><body><script>'
        'var origins=["https://hbyim.github.io","https://yimschedulers.netlify.app"];if(window.opener){origins.forEach(function(o){window.opener.postMessage("' + msg + '",o);});}'
        f'window.close();'
        f'</script></body></html>'
    )

def handle_auth_status():
    raw = sb_setting_get('google_tokens')
    try: tokens = json.loads(raw) if raw else {}
    except: tokens = {}
    return ok({'authenticated': bool(tokens.get('refresh_token'))})

def handle_auth_logout():
    sb_setting_del('google_tokens')
    return ok({'ok': True})

def handle_gcal_list():
    creds = get_gcal_creds()
    if not creds: return err('Not authenticated', 401)
    try:
        now      = datetime.now(timezone.utc)
        time_min = (now - timedelta(days=30)).strftime('%Y-%m-%dT%H:%M:%SZ')
        time_max = (now + timedelta(days=90)).strftime('%Y-%m-%dT%H:%M:%SZ')
        r = gcal_req('get', '/calendars/primary/events', creds, params={
            'timeMin': time_min, 'timeMax': time_max,
            'singleEvents': 'true', 'orderBy': 'startTime', 'maxResults': 250,
        })
        if not r.ok: print(f'Google Calendar API error {r.status_code}: {r.text}'); return err('Google 캘린더 요청에 실패했습니다.', r.status_code)
        return ok([gcal_to_app(ev) for ev in r.json().get('items', [])])
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_gcal_create(data):
    creds = get_gcal_creds()
    if not creds: return err('Not authenticated', 401)
    try:
        r = gcal_req('post', '/calendars/primary/events', creds, json=app_to_gcal(data))
        if not r.ok: print(f'Google Calendar API error {r.status_code}: {r.text}'); return err('Google 캘린더 요청에 실패했습니다.', r.status_code)
        return ok(gcal_to_app(r.json()), 201)
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_gcal_update(gcal_id, data):
    creds = get_gcal_creds()
    if not creds: return err('Not authenticated', 401)
    try:
        r = gcal_req('put', f'/calendars/primary/events/{gcal_id}', creds, json=app_to_gcal(data))
        if not r.ok: print(f'Google Calendar API error {r.status_code}: {r.text}'); return err('Google 캘린더 요청에 실패했습니다.', r.status_code)
        return ok(gcal_to_app(r.json()))
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_gcal_delete(gcal_id):
    creds = get_gcal_creds()
    if not creds: return err('Not authenticated', 401)
    try:
        r = gcal_req('delete', f'/calendars/primary/events/{gcal_id}', creds)
        if r.status_code not in (200, 204):
            print(f'Google Calendar API error {r.status_code}: {r.text}'); return err('Google 캘린더 요청에 실패했습니다.', r.status_code)
        return ok({'ok': True})
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_icloud_status():
    if not icloud_is_configured():
        return ok({'configured': False, 'connected': False})
    try:
        calendar = get_icloud_calendar()
        return ok({
            'configured': True,
            'connected': True,
            'calendar': calendar.get_display_name(),
        })
    except Exception as e:
        return ok({
            'configured': True,
            'connected': False,
            'error': 'iCloud 연결에 실패했습니다.',
        })

def handle_icloud_list():
    if not icloud_is_configured():
        return err('iCloud not configured', 404)
    try:
        now = datetime.now(LOCAL_TZ)
        calendar = get_icloud_calendar()
        caldav_events = calendar.search(
            start=now - timedelta(days=30),
            end=now + timedelta(days=90),
            event=True,
            expand=True,
        )
        events = []
        for caldav_event in caldav_events:
            events.extend(caldav_object_to_app(caldav_event))
        return ok(events)
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_icloud_create(data):
    if not icloud_is_configured():
        return err('iCloud not configured', 404)
    try:
        uid = str(uuid.uuid4())
        calendar = get_icloud_calendar()
        saved = calendar.save_event(app_to_ical(data, uid=uid))
        parsed = caldav_object_to_app(saved)
        fallback = {**data, 'id': f'icloud_{uid}', 'icloudId': uid,
                    'source': 'icloud'}
        return ok(parsed[0] if parsed else fallback, 201)
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_icloud_update(icloud_id, data):
    if not icloud_is_configured():
        return err('iCloud not configured', 404)
    try:
        calendar = get_icloud_calendar()
        event = find_icloud_event(calendar, icloud_id)
        event.data = app_to_ical(data, uid=icloud_id)
        event.save()
        parsed = caldav_object_to_app(event)
        fallback = {**data, 'id': f'icloud_{icloud_id}',
                    'icloudId': icloud_id, 'source': 'icloud'}
        return ok(parsed[0] if parsed else fallback)
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

def handle_icloud_delete(icloud_id):
    if not icloud_is_configured():
        return err('iCloud not configured', 404)
    try:
        calendar = get_icloud_calendar()
        find_icloud_event(calendar, icloud_id).delete()
        return ok({'ok': True})
    except Exception as e:
        print(f'server error: {e}'); return err('서버 오류가 발생했습니다.')

# ─── 메인 핸들러 (Netlify Functions 진입점) ────────────────────────────────────
def handler(event, context):
    method = event.get('httpMethod', 'GET')
    path   = event.get('path', '/')
    qs     = event.get('queryStringParameters') or {}
    body   = event.get('body') or '{}'

    # CORS preflight
    if method == 'OPTIONS':
        return {'statusCode': 200, 'headers': CORS_HEADERS, 'body': ''}

    # /api 접두사 제거 후 라우팅
    route = re.sub(r'^/api', '', path)

    try:
        data = json.loads(body) if body and body != '{}' else {}
    except Exception:
        data = {}

    try:
        # Config (Supabase 연결 정보 — anon key는 공개 가능)
        if route == '/config' and method == 'GET':
            url, key = get_config()
            return ok({'supabaseUrl': url, 'supabaseKey': key})

        # Health
        if route == '/health' and method == 'GET':
            return handle_health()

        # Local events (Supabase)
        if route == '/events':
            if method == 'GET':  return handle_get_events()
            if method == 'POST': return handle_create_event(data)

        m = re.match(r'^/events/([^/]+)$', route)
        if m:
            eid = m.group(1)
            if method == 'PUT':    return handle_update_event(eid, data)
            if method == 'DELETE': return handle_delete_event(eid)


        # Google OAuth
        if route == '/auth/google' and method == 'GET':
            return handle_auth_google()
        if route == '/auth/callback' and method == 'GET':
            return handle_auth_callback(qs.get('code'), qs.get('error'))
        if route == '/auth/status' and method == 'GET':
            return handle_auth_status()
        if route == '/auth/logout' and method == 'POST':
            return handle_auth_logout()

        # Google Calendar CRUD
        if route == '/gcal/events':
            if method == 'GET':  return handle_gcal_list()
            if method == 'POST': return handle_gcal_create(data)

        m = re.match(r'^/gcal/events/([^/]+)$', route)
        if m:
            gid = m.group(1)
            if method == 'PUT':    return handle_gcal_update(gid, data)
            if method == 'DELETE': return handle_gcal_delete(gid)

        # iCloud Calendar (환경변수 설정 시에만 활성화)
        if route == '/icloud/status' and method == 'GET':
            return handle_icloud_status()
        if route == '/icloud/events':
            if method == 'GET':  return handle_icloud_list()
            if method == 'POST': return handle_icloud_create(data)

        m = re.match(r'^/icloud/events/([^/]+)$', route)
        if m:
            iid = m.group(1)
            if method == 'PUT':    return handle_icloud_update(iid, data)
            if method == 'DELETE': return handle_icloud_delete(iid)

        return err('Not found', 404)

    except Exception as e:
        print(f'internal error: {e}'); return err('서버 오류가 발생했습니다.', 500)
