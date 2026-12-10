(()=>{
  'use strict';
  const panel=document.getElementById('panel'),tabs=document.getElementById('tabs');
  if(!panel||!tabs)return;
  let currentStudent='',receiptTabOpen=false;
  const make=(tag,className,text)=>{const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=text;return node};
  const learnerId=()=>document.getElementById('learnerSelect')?.value||window.__DIPVTC_PORTAL_PAYMENT__?.studentId||'';
  async function fillReceipts(card,studentId,status){
    try{
      const response=await fetch('/api/portal/payments/fees-audit-receipts?studentId='+encodeURIComponent(studentId),{credentials:'same-origin',cache:'no-store'}),data=await response.json().catch(()=>({}));
      if(!response.ok)throw Error(data.error||'Receipts could not be loaded.');
      if(!card.isConnected)return;
      status.remove();
      const receipts=Array.isArray(data.receipts)?data.receipts:[];
      if(!receipts.length){card.append(make('p','empty','No Fees Audit receipts have been sent to this portal yet.'));return}
      const receiptItem=receipt=>{
        const item=make('section','card receipt-download-item'),title=make('h3','',(receipt.receipt||'Official receipt')+' · '+(receipt.date||'')),details=make('p','',[(receipt.term||'')+(receipt.year?' '+receipt.year:''),receipt.class,receipt.dept].filter(Boolean).join(' · ')),fees=make('p','footnote',(receipt.items||[]).map(line=>line.category+' · '+line.currency+' '+Number(line.paidAmount||0).toFixed(2)).join(' | ')),total=make('p','','Total paid: '+receipt.currency+' '+Number(receipt.paidAmount||0).toFixed(2)),download=make('a','profile-save','Download receipt');
        download.href='/api/portal/payments/fees-audit-receipts/'+encodeURIComponent(receipt.id)+'/download?studentId='+encodeURIComponent(studentId);download.target='_blank';download.rel='noopener';download.textContent='Download receipt PDF';item.append(title,details,fees,total,download);return item
      };
      const latest=make('div','rows');receipts.slice(0,2).forEach(receipt=>latest.append(receiptItem(receipt)));card.append(latest);
      if(receipts.length>2){
        const history=make('details','receipt-history'),toggle=make('summary','','View older receipts ('+(receipts.length-2)+')'),older=make('div','receipt-history-list');
        receipts.slice(2).forEach(receipt=>older.append(receiptItem(receipt)));history.append(toggle,older);card.append(history)
      }
    }catch(error){if(card.isConnected)status.textContent=error.message||'Receipts could not be loaded.'}
  }  function buildReceiptCard(studentId){const card=make('article','card fees-audit-parent-receipts'),title=make('h2','','Official payment receipts'),intro=make('p','footnote','Download receipts sent by the Finance or Owner office.'),status=make('p','footnote','Loading receipts…');card.append(title,intro,status);fillReceipts(card,studentId,status);return card}
  function showReceiptTab(){const studentId=learnerId();receiptTabOpen=true;for(const button of tabs.children)button.classList.toggle('active',button===receiptButton);panel.replaceChildren(make('div','panel-head','Payment receipts'));if(!studentId){panel.append(make('article','card','Select a learner to view sent receipts.'));return}currentStudent=studentId;panel.append(buildReceiptCard(studentId))}
  const receiptButton=make('button','', 'Payment receipts');receiptButton.type='button';receiptButton.dataset.feesAuditReceipts='true';receiptButton.addEventListener('click',showReceiptTab);
  function ensureReceiptButton(){if(!receiptButton.isConnected&&tabs.children.length)tabs.append(receiptButton)}
  function ensureOverviewCard(){if(receiptTabOpen)return;const studentId=learnerId(),paymentCard=panel.querySelector('.payment-overview,.payment-gate-card');if(!studentId||!paymentCard)return;if(currentStudent!==studentId){panel.querySelector('.fees-audit-parent-receipts')?.remove();currentStudent=studentId}if(panel.querySelector('.fees-audit-parent-receipts'))return;paymentCard.insertAdjacentElement('afterend',buildReceiptCard(studentId))}
  function ensure(){ensureReceiptButton();ensureOverviewCard()}
  new MutationObserver(ensure).observe(panel,{childList:true,subtree:true});
  new MutationObserver(ensureReceiptButton).observe(tabs,{childList:true});
  document.getElementById('learnerSelect')?.addEventListener('change',()=>{currentStudent='';receiptTabOpen=false;setTimeout(ensure,0)});
  ensure();
})();
