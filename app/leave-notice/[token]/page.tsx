// app/leave-notice/[token]/page.tsx
// 연차 사용촉진 통보 확인 페이지 (로그인 없음, 토큰 필수)
// 데이터는 클라이언트에서 /api/leave-notice/[token] 으로 조회한다 (service_role 은 서버 API 안에서만 사용).

import type { Metadata } from 'next'
import LeaveNoticeClient from './LeaveNoticeClient'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '연차 사용촉진 통보',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

export default async function LeaveNoticePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  return <LeaveNoticeClient token={token} />
}
