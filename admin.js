(function(){
  'use strict';
  document.addEventListener('submit',e=>{const f=e.target.closest('form[data-confirm]');if(f&&!window.confirm(f.dataset.confirm))e.preventDefault()});
  document.addEventListener('click',e=>{const b=e.target.closest('button[data-confirm]');if(b&&!window.confirm(b.dataset.confirm)){e.preventDefault();e.stopPropagation()}});
  document.addEventListener('change',e=>{if(e.target.matches('[data-auto-submit]'))e.target.form?.submit()});
  const $=(s,r=document)=>r.querySelector(s);const $$=(s,r=document)=>[...r.querySelectorAll(s)];
  const money=v=>Number(v||0).toLocaleString('fr-MA',{minimumFractionDigits:2,maximumFractionDigits:2})+' د.م.';
  const csrf=document.querySelector('meta[name="csrf-token"]')?.content||'';
  function toast(message){let el=$('#admin-toast');if(!el){el=document.createElement('div');el.id='admin-toast';el.className='toast';document.body.appendChild(el)}el.textContent=message;el.classList.add('show');clearTimeout(el._t);el._t=setTimeout(()=>el.classList.remove('show'),2600)}
  $('#mobile-menu')?.addEventListener('click',()=>$('#admin-sidebar')?.classList.toggle('open'));
  $$('[data-print]').forEach(b=>b.addEventListener('click',()=>window.print()));

  // Product image preview
  $$('input[type=file][data-preview]').forEach(input=>input.addEventListener('change',()=>{const img=$(input.dataset.preview);if(input.files[0]&&img)img.src=URL.createObjectURL(input.files[0])}));

  // Dynamic purchase rows
  const purchaseItems=$('#purchase-items');
  if(purchaseItems){
    const template=$('#purchase-template').innerHTML;
    function reindex(){$$('.purchase-line',purchaseItems).forEach((row,i)=>{$$('[name]',row).forEach(input=>{input.name=input.name.replace(/items\[\d+\]/,'items['+i+']')})})}
    $('#add-purchase-row')?.addEventListener('click',()=>{purchaseItems.insertAdjacentHTML('beforeend',template);reindex()});
    purchaseItems.addEventListener('click',e=>{if(e.target.matches('[data-remove-row]')){e.target.closest('.purchase-line').remove();reindex()}});
  }

  // Point of sale
  const posRoot=$('#pos-root');
  if(posRoot){
    const catalog=JSON.parse($('#pos-catalog').textContent);let basket=[];let posIdempotencyKey=makePosKey();let posIdempotencyFingerprint=null;
    function makePosKey(){if(window.crypto?.randomUUID)return window.crypto.randomUUID();const bytes=new Uint8Array(16);window.crypto.getRandomValues(bytes);bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;const hex=[...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');return hex.slice(0,8)+'-'+hex.slice(8,12)+'-'+hex.slice(12,16)+'-'+hex.slice(16,20)+'-'+hex.slice(20)}
    function renewPosKey(){const fingerprint=JSON.stringify({items:basket.map(i=>({product_id:i.product.id,quantity:i.quantity})),paid:Number($('#pos-paid').value||0),discount:Number($('#pos-discount').value||0),customer_id:$('#pos-customer').value||null,payment_method:$('#pos-method').value||'cash'});if(fingerprint!==posIdempotencyFingerprint){posIdempotencyKey=makePosKey();posIdempotencyFingerprint=fingerprint}}
    const list=$('#pos-cart-items');
    renewPosKey();
    function find(id){return catalog.find(p=>p.id===Number(id))}
    function subtotal(){return basket.reduce((s,i)=>s+i.product.selling_price*i.quantity,0)}
    function paint(){
      list.replaceChildren();
      if(!basket.length){
        const empty=document.createElement('div');empty.className='empty-state';empty.style.padding='24px';
        const message=document.createElement('div');message.className='muted small';message.textContent='السلة فارغة';
        empty.append(message);list.append(empty);
      }else{
        basket.forEach(i=>{
          const item=document.createElement('div');item.className='pos-cart-item';
          const details=document.createElement('div');
          const name=document.createElement('b');name.textContent=String(i.product.name_ar||'');
          const price=document.createElement('div');price.className='muted';price.textContent=money(i.product.selling_price);
          details.append(name,price);
          const fractional=['kg','liter'].includes(i.product.unit);const quantity=document.createElement('input');quantity.type='number';quantity.min=fractional?'0.01':'1';quantity.step=fractional?'0.01':'1';quantity.value=String(i.quantity);quantity.dataset.posQty=String(i.product.id);
          const remove=document.createElement('button');remove.type='button';remove.dataset.posRemove=String(i.product.id);remove.textContent='×';
          item.append(details,quantity,remove);list.append(item);
        });
      }
      $('#pos-subtotal').textContent=money(subtotal());$('#pos-total').textContent=money(subtotal()-Number($('#pos-discount').value||0));
      const paid=Number($('#pos-paid').value||0);$('#pos-change').textContent=money(Math.max(0,paid-(subtotal()-Number($('#pos-discount').value||0))));
    }
    function add(id){const p=find(id);if(!p)return;if(p.stock<=0)return toast('المنتج نفد من المخزون');const line=basket.find(i=>i.product.id===p.id);if(line){if(line.quantity>=p.stock)return toast('الكمية تتجاوز المخزون');line.quantity++}else basket.push({product:p,quantity:1});renewPosKey();paint()}
    $('#pos-search-form')?.addEventListener('submit',e=>{e.preventDefault();const q=$('#pos-search').value.trim().toLowerCase();const p=catalog.find(p=>p.barcode===q||p.sku.toLowerCase()===q||p.name_ar.includes(q)||p.name_fr.toLowerCase().includes(q));if(p)add(p.id);else toast('المنتج غير موجود');$('#pos-search').value=''});
    $('#pos-products')?.addEventListener('click',e=>{const b=e.target.closest('[data-pos-add]');if(b)add(b.dataset.posAdd)});
    list.addEventListener('click',e=>{const b=e.target.closest('[data-pos-remove]');if(b){basket=basket.filter(i=>i.product.id!==Number(b.dataset.posRemove));renewPosKey();paint()}});
    list.addEventListener('change',e=>{if(e.target.matches('[data-pos-qty]')){const id=Number(e.target.dataset.posQty),p=find(id),line=basket.find(i=>i.product.id===id);if(!p||!line)return;const fractional=['kg','liter'].includes(p.unit);let q=Number(e.target.value);if(!Number.isFinite(q)||q<=0)q=fractional?0.01:1;q=fractional?Math.round((q+Number.EPSILON)*100)/100:Math.floor(q);q=Math.min(q,p.stock);if(q<=0)return toast('الكمية غير متوفرة');line.quantity=q;renewPosKey();paint()}});
    $('#pos-discount')?.addEventListener('input',()=>{renewPosKey();paint()});$('#pos-paid')?.addEventListener('input',()=>{renewPosKey();paint()});
    $('#pos-customer')?.addEventListener('change',renewPosKey);$('#pos-method')?.addEventListener('change',renewPosKey);
    $('#pos-clear')?.addEventListener('click',()=>{if(confirm('تفريغ السلة؟')){basket=[];renewPosKey();paint()}});
    $('#pos-form')?.addEventListener('submit',async e=>{
      e.preventDefault();const total=subtotal()-Number($('#pos-discount').value||0);const paid=Number($('#pos-paid').value||0);if(paid<total)return toast('المبلغ المدفوع غير كافٍ');
      const btn=$('#pos-pay');btn.disabled=true;btn.textContent='جارٍ إتمام البيع...';
      try{const r=await fetch('/api/admin/pos',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({items:basket.map(i=>({product_id:i.product.id,quantity:i.quantity})),paid,discount:Number($('#pos-discount').value||0),customer_id:$('#pos-customer').value||null,payment_method:$('#pos-method').value||'cash',idempotency_key:posIdempotencyKey})});const data=await r.json();if(!r.ok)throw new Error(data.error||'فشل البيع');window.location.href='/admin/sales/'+data.id}catch(err){toast(err.message);btn.disabled=false;btn.textContent='إتمام البيع'}
    });paint();
  }

  // QR scanner: native BarcodeDetector where supported, manual fallback everywhere.
  const scanner=$('#scanner-root');
  if(scanner){
    const video=$('#scanner-video'),status=$('#scanner-status'),result=$('#scanner-result'),manual=$('#manual-token');
    let stream=null,detecting=false,last='',scanTimer=null,canvas=null;
    async function look(token){
      token=String(token||'').trim();if(!token||token===last)return;last=token;
      status.textContent='جارٍ التحقق...';
      try{const r=await fetch('/api/admin/scan',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({token})});const data=await r.json();if(!r.ok)throw new Error(data.error||'رمز غير صالح');result.classList.remove('hidden');$('#scan-order').textContent=data.order_number;$('#scan-status').textContent=data.status;$('#scan-total').textContent=money(data.total);$('#scan-count').textContent=data.item_count;$('#scan-token').value=token;status.textContent='تم التحقق من الرمز';}
      catch(e){result.classList.add('hidden');status.textContent=e.message}
    }
    $('#scan-form')?.addEventListener('submit',e=>{e.preventDefault();last='';look(manual.value)});
    $('#confirm-handover')?.addEventListener('click',async()=>{
      const btn=$('#confirm-handover');btn.disabled=true;
      try{const r=await fetch('/api/admin/scan/confirm',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({token:$('#scan-token').value})});const data=await r.json();if(!r.ok)throw new Error(data.error||'تعذر تأكيد التسليم');result.classList.add('hidden');status.textContent='تم تأكيد التسليم بنجاح — '+data.receipt_number;last='';manual.value=''}catch(e){status.textContent=e.message}finally{btn.disabled=false}
    });
    $('#start-camera')?.addEventListener('click',async()=>{
      if(!navigator.mediaDevices?.getUserMedia){status.textContent='المتصفح لا يدعم الوصول للكاميرا. استخدم الإدخال اليدوي.';return}
      try{
        stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}}});
        video.srcObject=stream;await video.play();detecting=true;status.textContent='وجّه الكاميرا نحو رمز QR';
        if('BarcodeDetector' in window){
          const detector=new BarcodeDetector({formats:['qr_code']});
          const loop=async()=>{if(!detecting)return;try{const codes=await detector.detect(video);if(codes.length){look(codes[0].rawValue);await new Promise(r=>setTimeout(r,1800))}}catch(_){}if(detecting)requestAnimationFrame(loop)};
          loop();
        }else if(window.jsQR){
          canvas=document.createElement('canvas');const context=canvas.getContext('2d',{willReadFrequently:true});
          status.textContent='وضع التوافق مفعّل — وجّه الكاميرا نحو رمز QR';
          scanTimer=setInterval(()=>{
            if(!detecting||video.readyState<2||!video.videoWidth)return;
            const scale=Math.min(1,640/video.videoWidth);canvas.width=Math.round(video.videoWidth*scale);canvas.height=Math.round(video.videoHeight*scale);
            context.drawImage(video,0,0,canvas.width,canvas.height);
            try{const pixels=context.getImageData(0,0,canvas.width,canvas.height);const code=window.jsQR(pixels.data,pixels.width,pixels.height,{inversionAttempts:'dontInvert'});if(code)look(code.data)}catch(_){}
          },250);
        }else{
          status.textContent='تعذر تحميل محرك المسح. استخدم الإدخال اليدوي.';detecting=false;
        }
      }catch(e){status.textContent='تعذر تشغيل الكاميرا. تأكد من إذن HTTPS واستخدم الإدخال اليدوي.'}
    });
    $('#stop-camera')?.addEventListener('click',()=>{detecting=false;if(scanTimer)clearInterval(scanTimer);scanTimer=null;stream?.getTracks().forEach(t=>t.stop());video.srcObject=null;status.textContent='تم إيقاف الكاميرا'});
  }
})();
