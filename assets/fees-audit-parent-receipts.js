(()=>{
  'use strict';
  const panel=document.getElementById('panel');
  if(!panel)return;
  let currentStudent='';
  const make=(tag,className,text)=>{const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=text;return node};
  const ensure=()=>{
    const select=document.getElementById('learnerSelect'),studentId=select?.value;
    const paymentCard=panel.querySelector('.payment-overview,.payment-gate-card');
    if(!studentId||!paymentCard)return;
    if(currentStudent!==studentId){panel.querySelector('.fees-audit-parent-receipts')?.remove();currentStudent=studentId}
    if(panel.querySelector('.fees-audit-parent-receipts'))return;
    const card=make('article','card fees-audit-parent-receipts'),heading=make('h2','','Official payment receipts'),intro=make('p','footnote','Receipts sent by the Finance or Owner office are kept here for download.'),status=make('p','footnote','Loading receipts…');
    card.append(heading,intro,status);paymentCard.insertAdjacentElement('afterend',card);
    fetch('/api/portal/payments/fees-audit-receipts?studentId='+encodeURIComponent(studentId),{credentials:'same-origin',cache:'no-store'}).then(async response=>{const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(data.error||'Receipts could not be loaded.');if(!card.isConnected)return;status.remove();const receipts=Array.isArray(data.receipts)?data.receipts:[];if(!receipts.length){card.append(make('p','empty','No Fees Audit receipts have been sent to this portal yet.'));return}const list=make('div','rows');for(const receipt of receipts){const item=make('section','card receipt-download-item'),title=make('h3','',(receipt.receipt||'Official receipt')+' · '+(receipt.date||'')),details=make('p','',[(receipt.term||'')+(receipt.year?' '+receipt.year:''),receipt.class,receipt.dept].filter(Boolean).join(' · ')),fees=make('p','footnote',(receipt.items||[]).map(line=>line.category+' · '+line.currency+' '+Number(line.paidAmount||0).toFixed(2)).join(' | ')),total=make('p','','Total paid: '+receipt.currency+' '+Number(receipt.paidAmount||0).toFixed(2)),download=make('a','profile-save','Download receipt');download.href='/api/portal/payments/fees-audit-receipts/'+encodeURIComponent(receipt.id)+'/download?studentId='+encodeURIComponent(studentId);download.setAttribute('download',(receipt.receipt||'payment-receipt')+'.html');item.append(title,details,fees,total,download);list.append(item)}card.append(list)}).catch(error=>{if(card.isConnected)status.textContent=error.message||'Receipts could not be loaded.'});
  };
  new MutationObserver(ensure).observe(panel,{childList:true,subtree:true});
  document.getElementById('learnerSelect')?.addEventListener('change',()=>{currentStudent='';setTimeout(ensure,0)});
  ensure();
})();
