(function(){
  'use strict';
  const KEY='aza_market_cart_v1';
  const $=(s,r=document)=>r.querySelector(s);
  const $$=(s,r=document)=>[...r.querySelectorAll(s)];
  const money=v=>Number(v||0).toLocaleString('fr-MA',{minimumFractionDigits:2,maximumFractionDigits:2})+' د.م.';
  const units={piece:'وحدة',kg:'كغ',gram:'غرام',liter:'لتر',box:'علبة'};
  function cart(){try{return JSON.parse(localStorage.getItem(KEY)||'[]').filter(x=>x&&x.id&&x.quantity>0)}catch(_){return[]}}
  function save(items){localStorage.setItem(KEY,JSON.stringify(items));updateCount();document.dispatchEvent(new CustomEvent('cart:changed'))}
  function updateCount(){const n=cart().reduce((s,i)=>s+Number(i.quantity),0);$$('[data-cart-count]').forEach(el=>el.textContent=n)}
  function toast(message){let el=$('#toast');if(!el){el=document.createElement('div');el.id='toast';el.className='toast';document.body.appendChild(el)}el.textContent=message;el.classList.add('show');clearTimeout(el._t);el._t=setTimeout(()=>el.classList.remove('show'),2600)}
  function add(id,qty=1){id=Number(id);qty=Number(qty);const items=cart();const found=items.find(i=>Number(i.id)===id);if(found)found.quantity+=qty;else items.push({id,quantity:qty});save(items);toast('تمت الإضافة إلى السلة')}
  window.azaAdd=add;
  $$('[data-add]').forEach(btn=>btn.addEventListener('click',()=>add(btn.dataset.add,btn.dataset.quantity||1)));

  async function products(){const r=await fetch('/api/products?all=1');if(!r.ok)throw new Error('تعذر تحميل المنتجات');return r.json()}
  const defaultSettings={delivery_fee_per_600:10,free_delivery_threshold:null,delivery_enabled:true,pickup_enabled:true};
  async function checkoutSettings(){try{const r=await fetch('/api/store-settings',{headers:{Accept:'application/json'}});if(!r.ok)throw new Error('settings unavailable');const s=await r.json();return{delivery_fee_per_600:Number.isFinite(Number(s.delivery_fee_per_600))?Math.max(0,Number(s.delivery_fee_per_600)):10,free_delivery_threshold:s.free_delivery_threshold==null?null:Math.max(0,Number(s.free_delivery_threshold)),delivery_enabled:s.delivery_enabled===true,pickup_enabled:s.pickup_enabled===true}}catch(_){return defaultSettings}}
  function deliveryFee(subtotal,method,settings){if(method!=='delivery')return 0;if(settings.free_delivery_threshold!==null&&subtotal>=settings.free_delivery_threshold)return 0;return Math.ceil(subtotal/600)*settings.delivery_fee_per_600}
  function totals(items,method,settings){const subtotal=Math.round((items.reduce((s,i)=>s+Number(i.product.selling_price)*i.quantity,0)+Number.EPSILON)*100)/100;const fee=deliveryFee(subtotal,method,settings);return{subtotal,fee,total:subtotal+fee}}

  async function renderCart(){
    const root=$('#cart-page');if(!root)return;
    const list=$('#cart-items'),empty=$('#cart-empty'),summary=$('#cart-summary');
    let all=[],settings=defaultSettings;try{[all,settings]=await Promise.all([products(),checkoutSettings()])}catch(e){toast(e.message);return}
    const pickup=$('input[name="fulfillment"][value="pickup"]'),delivery=$('input[name="fulfillment"][value="delivery"]');
    if(pickup)pickup.disabled=!settings.pickup_enabled;if(delivery)delivery.disabled=!settings.delivery_enabled;
    if(pickup&&!settings.pickup_enabled&&delivery&&settings.delivery_enabled)delivery.checked=true;
    if(delivery&&!settings.delivery_enabled&&pickup&&settings.pickup_enabled)pickup.checked=true;
    const checkoutButton=$('#checkout-btn');if(checkoutButton&&!settings.pickup_enabled&&!settings.delivery_enabled){checkoutButton.disabled=true;checkoutButton.textContent='الطلب غير متاح حالياً'}
    function paint(){
      const items=cart().map(line=>({...line,product:all.find(p=>p.id===Number(line.id))})).filter(i=>i.product);
      if(!items.length){list.innerHTML='';empty.classList.remove('hidden');summary.classList.add('hidden');return}
      empty.classList.add('hidden');summary.classList.remove('hidden');
      list.innerHTML=items.map(i=>`<div class="cart-item" data-line="${i.id}">
        <a href="/products/${i.product.id}"><img src="${i.product.image||'/images/category-pantry.jpg'}" alt="${i.product.name_ar}"></a>
        <div><a href="/products/${i.product.id}"><h3>${i.product.name_ar}</h3></a><div class="small muted">${money(i.product.selling_price)} / ${units[i.product.unit]||i.product.unit}</div>
        <div class="quantity-control mt-1"><button type="button" data-dec aria-label="تقليل">−</button><input type="number" min="1" step="1" value="${i.quantity}" data-qty aria-label="الكمية"><button type="button" data-inc aria-label="زيادة">+</button></div></div>
        <div class="text-center"><div class="price">${money(i.product.selling_price*i.quantity)}</div><button class="remove mt-1" data-remove title="حذف">×</button></div>
      </div>`).join('');
      const method=$('input[name="fulfillment"]:checked')?.value|| (settings.pickup_enabled?'pickup':'delivery');const t=totals(items,method,settings);
      $('#sum-subtotal').textContent=money(t.subtotal);$('#sum-delivery').textContent=t.fee?money(t.fee):'مجاني';$('#sum-total').textContent=money(t.total);
      $('#delivery-address-wrap').classList.toggle('hidden',method!=='delivery');
      const feeHint=$('#delivery-fee-hint'),freeHint=$('#free-delivery-hint');
      if(feeHint)feeHint.textContent='رسوم التوصيل: '+money(settings.delivery_fee_per_600)+' لكل 600 د.م. أو جزء منها.';
      if(freeHint){if(method==='delivery'&&settings.free_delivery_threshold!==null&&t.subtotal<settings.free_delivery_threshold){freeHint.textContent='باقي '+money(settings.free_delivery_threshold-t.subtotal)+' باش تستافد من التوصيل المجاني.';freeHint.classList.remove('hidden')}else if(method==='delivery'&&t.fee===0&&settings.free_delivery_threshold!==null){freeHint.textContent='مبروك! حصلت على التوصيل المجاني.';freeHint.classList.remove('hidden')}else{freeHint.textContent='';freeHint.classList.add('hidden')}}
      $$('[data-line]',list).forEach(row=>{
        const id=Number(row.dataset.line);const input=$('[data-qty]',row);
        $('[data-dec]',row).onclick=()=>change(id,Number(input.value)-1);
        $('[data-inc]',row).onclick=()=>change(id,Number(input.value)+1);
        input.onchange=()=>change(id,Number(input.value));
        $('[data-remove]',row).onclick=()=>{save(cart().filter(i=>Number(i.id)!==id));paint()};
      });
    }
    function change(id,qty){qty=Math.max(1,Math.min(999,Math.floor(qty||1)));save(cart().map(i=>Number(i.id)===id?{...i,quantity:qty}:i));paint()}
    $$('input[name="fulfillment"]').forEach(r=>r.addEventListener('change',paint));
    $('#checkout-form')?.addEventListener('submit',async e=>{
      e.preventDefault();const btn=$('#checkout-btn');const method=$('input[name="fulfillment"]:checked').value;
      const lines=cart();if(!lines.length)return;
      if((method==='delivery'&&!settings.delivery_enabled)||(method==='pickup'&&!settings.pickup_enabled)){toast('طريقة الاستلام المختارة غير متاحة حالياً');btn.disabled=false;btn.textContent='تأكيد الطلب';return}
      btn.disabled=true;btn.textContent='جارٍ تأكيد الطلب...';
      try{
        const r=await fetch('/api/orders',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':window.CSRF_TOKEN},body:JSON.stringify({
          items:lines.map(line=>({product_id:line.id,quantity:line.quantity})),fulfillment:method,customer_name:$('#customer-name').value,phone:$('#customer-phone').value,address:$('#customer-address').value,notes:$('#order-notes').value
        })});const data=await r.json();if(!r.ok)throw new Error(data.error||'تعذر إنشاء الطلب');save([]);window.location.href='/account/orders/'+data.id+'?created=1';
      }catch(err){toast(err.message);btn.disabled=false;btn.textContent='تأكيد الطلب'} 
    });
    paint();document.addEventListener('cart:changed',paint);
  }

  const detail=$('#product-detail');if(detail){const input=$('#detail-qty');$('#detail-dec')?.addEventListener('click',()=>input.value=Math.max(1,Number(input.value)-1));$('#detail-inc')?.addEventListener('click',()=>input.value=Math.min(999,Number(input.value)+1));$('#detail-add')?.addEventListener('click',()=>add(detail.dataset.id,input.value))}

  $$('[data-share-qr]').forEach(btn=>btn.addEventListener('click',async()=>{
    const src=btn.dataset.shareQr;const order=btn.dataset.order;
    try{
      const blob=await(await fetch(src)).blob();const file=new File([blob],`${order}.png`,{type:'image/png'});
      if(navigator.canShare&&navigator.canShare({files:[file]})){await navigator.share({files:[file],title:'AZA MARKET',text:`رمز طلب ${order}`});return}
      const a=document.createElement('a');a.href=src;a.download=`${order}.png`;a.click();toast('تم تنزيل رمز QR');
    }catch(e){if(e.name!=='AbortError')toast('تعذرت المشاركة، يمكنك تنزيل الرمز')}
  }));
  $$('[data-copy]').forEach(btn=>btn.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(btn.dataset.copy);toast('تم النسخ')}catch(_){toast('تعذر النسخ')}}));

  updateCount();renderCart();
  if('serviceWorker' in navigator)window.addEventListener('load',()=>navigator.serviceWorker.register('/sw.js').catch(()=>{}));
})();
