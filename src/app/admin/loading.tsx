import { AdminPageWrapper } from "./_components/AdminUI";

export default function AdminLoading() {
  return (
    <AdminPageWrapper>
      <div className="animate-pulse space-y-6">
        <div className="space-y-2.5">
          <div className="h-7 w-44 rounded-lg bg-slate-200" />
          <div className="h-4 w-72 rounded bg-slate-200/80" />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-24 rounded-xl bg-white border border-slate-200 p-4 space-y-3"
            >
              <div className="h-3.5 w-24 rounded bg-slate-200" />
              <div className="h-6 w-16 rounded bg-slate-200" />
            </div>
          ))}
        </div>

        <div className="rounded-xl bg-white border border-slate-200 overflow-hidden">
          <div className="h-11 bg-slate-50 border-b border-slate-200" />
          <div className="divide-y divide-slate-100">
            {[0, 1, 2, 3, 4, 5].map((row) => (
              <div key={row} className="px-4 py-4 flex items-center gap-4">
                <div className="w-8 h-8 rounded-full bg-slate-200 shrink-0" />
                <div className="h-4 w-40 rounded bg-slate-200" />
                <div className="h-4 w-48 rounded bg-slate-100 ml-auto" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </AdminPageWrapper>
  );
}
