import { useStreamList } from "@streamfi/react";
import { useMemo, useState } from "react";
import StreamCard from "./StreamCard";
import "./StreamList.css";

/**
 * Displays all streams for the current account using the useStreamList hook.
 */
export default function StreamList() {
  const { streams, loading, error, refetch } = useStreamList();
  const [sort, setSort] = useState<"newest" | "balance" | "ending">("newest");

  const sortedStreams = useMemo(
    () =>
      [...(streams ?? [])].sort((a, b) => {
        if (sort === "balance")
          return Number(b.ratePerSecond - a.ratePerSecond);
        if (sort === "ending")
          return (
            (a.endTime || Number.MAX_SAFE_INTEGER) -
            (b.endTime || Number.MAX_SAFE_INTEGER)
          );
        return Number(b.id - a.id);
      }),
    [streams, sort],
  );

  if (error) {
    return (
      <div className="error-box">
        <p>
          <strong>Error loading streams:</strong>
        </p>
        <p>{error.message}</p>
        <button onClick={refetch} className="btn btn-secondary">
          Retry
        </button>
      </div>
    );
  }

  if (loading) {
    return <div className="loading">Loading streams...</div>;
  }

  if (!streams || streams.length === 0) {
    return (
      <div className="empty-state">
        <p>No streams found. Create one to get started!</p>
      </div>
    );
  }

  return (
    <div className="stream-list">
      <div className="stream-toolbar">
        <div className="stream-count">
          {streams.length} stream{streams.length !== 1 ? "s" : ""}
        </div>
        <label className="sort-control">
          Sort by
          <select
            value={sort}
            onChange={(event) => setSort(event.target.value as typeof sort)}
            aria-label="Sort streams"
          >
            <option value="newest">Newest</option>
            <option value="balance">Highest balance</option>
            <option value="ending">Soonest ending</option>
          </select>
        </label>
      </div>
      <div className="stream-grid">
        {sortedStreams.map((stream) => (
          <StreamCard key={stream.id} stream={stream} onUpdate={refetch} />
        ))}
      </div>
    </div>
  );
}
