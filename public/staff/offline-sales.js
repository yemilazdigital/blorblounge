export function createOfflineSalesStore(storage, project, accountId, workspace) {
  const prefix = 'bilorb:offline-sales:' + project + ':' + accountId + ':' + workspace + ':';
  const lastKey = 'bilorb:offline-sales:' + project + ':' + accountId + ':last-workspace';
  const read = key => {
    try { return JSON.parse(storage.getItem(key)); }
    catch { return null; }
  };
  function write(key,value) {
    try {
      storage.setItem(key,JSON.stringify(value));
      if (storage.getItem(key) === null) throw new Error('Local storage unavailable');
    } catch {
      throw new Error('This device could not save the order. Keep the form open and contact management before leaving the page.');
    }
  }
  const draftKey=prefix+'draft';
  const queueKey=id=>prefix+'booking:'+id;
  return {
    readSnapshot:()=>read(prefix+'snapshot'),
    saveSnapshot(snapshot) {
      write(prefix+'snapshot',snapshot);
      write(lastKey,workspace);
    },
    invalidateSnapshot() {
      storage.removeItem(prefix+'snapshot');
      if (read(lastKey)===workspace) storage.removeItem(lastKey);
    },
    readDraft:()=>read(draftKey),
    saveDraft:draft=>write(draftKey,draft),
    clearDraft(id) {
      if (read(draftKey)?.id===id) storage.removeItem(draftKey);
    },
    readBooking:id=>read(queueKey(id)),
    saveBooking:booking=>write(queueKey(booking.id),booking),
    removeBooking:id=>storage.removeItem(queueKey(id)),
    listBookings() {
      const bookings=[];
      try {
        for(let i=0;i<storage.length;i++) {
          const key=storage.key(i);
          if(key?.startsWith(prefix+'booking:')) {
            const booking=read(key);
            if(booking?.id) bookings.push(booking);
          }
        }
      } catch { return []; }
      return bookings.sort((a,b)=>a.capturedAt.localeCompare(b.capturedAt));
    }
  };
}

export function lastOfflineWorkspace(storage,project,accountId) {
  try {
    const workspace=JSON.parse(storage.getItem('bilorb:offline-sales:'+project+':'+accountId+':last-workspace'));
    return ['server','cashier'].includes(workspace)?workspace:null;
  } catch { return null; }
}

export function usableOfflineSnapshot(snapshot,now=Date.now()) {
  return snapshot?.allowed===true && Array.isArray(snapshot.items) &&
    Number.isFinite(snapshot.verifiedAt) && now>=snapshot.verifiedAt && now-snapshot.verifiedAt<=12*60*60*1000;
}

export const isConnectionError = error =>
  error instanceof TypeError && /fetch|network|load failed|connection|internet/i.test(error.message) ||
  error?.name==='AbortError' || error?.name==='TimeoutError';
