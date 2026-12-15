(function(){
  'use strict';
  document.addEventListener('submit',e=>{const f=e.target.closest('form[data-confirm]');if(f&&!window.confirm(f.dataset.confirm))e.preventDefault()});
  document.addEventListener('click',e=>{const b=e.target.closest('button[data-confirm]');if(b&&!window.confirm(b.dataset.confirm)){e.preventDefault();e.stopPropagation()}});
  document.addEventListener('change',e=>{if(e.target.matches('[data-auto-submit]'))e.target.form?.submit()});
  const KEY='aza_market_cart_v1';
  const COUPON_KEY='aza_market_coupon_v1';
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
  function totals(items,method,settings,discount=0){const subtotal=Math.round((items.reduce((s,i)=>s+Number(i.product.selling_price)*i.quantity,0)+Number.EPSILON)*100)/100;const fee=deliveryFee(subtotal,method,settings);const safeDiscount=Math.max(0,Math.min(subtotal,Number(discount)||0));return{subtotal,fee,discount:safeDiscount,total:Math.round((subtotal-safeDiscount+fee+Number.EPSILON)*100)/100}}
  function appliedCoupon(){try{const c=JSON.parse(localStorage.getItem(COUPON_KEY)||'null');return c&&c.code?c:null}catch(_){return null}}
  function saveCoupon(c){if(c)localStorage.setItem(COUPON_KEY,JSON.stringify(c));else localStorage.removeItem(COUPON_KEY)}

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
      if(!items.length){list.replaceChildren();empty.classList.remove('hidden');summary.classList.add('hidden');return}
      empty.classList.add('hidden');summary.classList.remove('hidden');
      list.replaceChildren();
      items.forEach(i=>{
        const productId=String(i.product.id);
        const productUrl='/products/'+encodeURIComponent(productId);
        const row=document.createElement('div');row.className='cart-item';row.dataset.line=String(i.id);
        const imageLink=document.createElement('a');imageLink.href=productUrl;
        const image=document.createElement('img');image.src=String(i.product.image||'/images/category-pantry.jpg');image.alt=String(i.product.name_ar||'');
        imageLink.append(image);
        const details=document.createElement('div');
        const nameLink=document.createElement('a');nameLink.href=productUrl;
        const name=document.createElement('h3');name.textContent=String(i.product.name_ar||'');nameLink.append(name);
        const meta=document.createElement('div');meta.className='small muted';meta.textContent=money(i.product.selling_price)+' / '+String(units[i.product.unit]||i.product.unit||'');
        const quantityControl=document.createElement('div');quantityControl.className='quantity-control mt-1';
        const decrease=document.createElement('button');decrease.type='button';decrease.dataset.dec='';decrease.setAttribute('aria-label','تقليل');decrease.textContent='−';
        const fractional=['kg','liter'].includes(i.product.unit);const quantity=document.createElement('input');quantity.type='number';quantity.min=fractional?'0.01':'1';quantity.step=fractional?'0.01':'1';quantity.value=String(i.quantity);quantity.dataset.qty='';quantity.setAttribute('aria-label','الكمية');
        const increase=document.createElement('button');increase.type='button';increase.dataset.inc='';increase.setAttribute('aria-label','زيادة');increase.textContent='+';
        quantityControl.append(decrease,quantity,increase);details.append(nameLink,meta,quantityControl);
        const actions=document.createElement('div');actions.className='text-center';
        const price=document.createElement('div');price.className='price';price.textContent=money(i.product.selling_price*i.quantity);
        const remove=document.createElement('button');remove.type='button';remove.className='remove mt-1';remove.dataset.remove='';remove.title='حذف';remove.textContent='×';
        actions.append(price,remove);row.append(imageLink,details,actions);list.append(row);
      });
      const method=$('input[name="fulfillment"]:checked')?.value|| (settings.pickup_enabled?'pickup':'delivery');
      const coupon=appliedCoupon();
      const couponDiscount=coupon&&Math.abs(Number(coupon.subtotal)-totals(items,method,settings).subtotal)<0.005?Number(coupon.discount)||0:0;
      const t=totals(items,method,settings,couponDiscount);
      $('#sum-subtotal').textContent=money(t.subtotal);$('#sum-delivery').textContent=t.fee?money(t.fee):'مجاني';$('#sum-total').textContent=money(t.total);
      const discountRow=$('#sum-discount-row');if(discountRow){discountRow.classList.toggle('hidden',!(coupon&&t.discount>0));$('#sum-discount').textContent='− '+money(t.discount);$('#sum-coupon-code').textContent=coupon?coupon.code:''}
      const couponInput=$('#coupon-code'),couponRemove=$('#coupon-remove'),couponApply=$('#coupon-apply');
      if(couponInput&&coupon&&document.activeElement!==couponInput)couponInput.value=coupon.code;
      if(couponRemove)couponRemove.classList.toggle('hidden',!coupon);
      if(couponApply)couponApply.classList.toggle('hidden',Boolean(coupon));
      if(coupon&&Math.abs(Number(coupon.subtotal)-t.subtotal)>=0.005)revalidateCoupon(items,method);
      $('#delivery-address-wrap').classList.toggle('hidden',method!=='delivery');
      const feeHint=$('#delivery-fee-hint'),freeHint=$('#free-delivery-hint');
      if(feeHint)feeHint.textContent='رسوم التوصيل: '+money(settings.delivery_fee_per_600)+' لكل 600 د.م. أو جزء منها.';
      if(freeHint){if(method==='delivery'&&settings.free_delivery_threshold!==null&&t.subtotal<settings.free_delivery_threshold){freeHint.textContent='باقي '+money(settings.free_delivery_threshold-t.subtotal)+' باش تستافد من التوصيل المجاني.';freeHint.classList.remove('hidden')}else if(method==='delivery'&&t.fee===0&&settings.free_delivery_threshold!==null){freeHint.textContent='مبروك! حصلت على التوصيل المجاني.';freeHint.classList.remove('hidden')}else{freeHint.textContent='';freeHint.classList.add('hidden')}}
      $$('[data-line]',list).forEach(row=>{
        const id=Number(row.dataset.line);const input=$('[data-qty]',row);
        const product=all.find(p=>p.id===id),step=['kg','liter'].includes(product?.unit)?0.01:1;
        $('[data-dec]',row).onclick=()=>change(id,Number(input.value)-step);
        $('[data-inc]',row).onclick=()=>change(id,Number(input.value)+step);
        input.onchange=()=>change(id,Number(input.value));
        $('[data-remove]',row).onclick=()=>{save(cart().filter(i=>Number(i.id)!==id));paint()};
      });
    }
    function change(id,qty){const product=all.find(p=>p.id===id),fractional=['kg','liter'].includes(product?.unit);qty=Number(qty);if(!Number.isFinite(qty)||qty<=0)qty=fractional?0.01:1;qty=fractional?Math.round((qty+Number.EPSILON)*100)/100:Math.floor(qty);qty=Math.max(fractional?0.01:1,Math.min(999,qty));save(cart().map(i=>Number(i.id)===id?{...i,quantity:qty}:i));paint()}
    let couponBusy=false;
    async function validateCoupon(code,items,method){
      const r=await fetch('/api/coupons/validate',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':document.querySelector('meta[name="csrf-token"]')?.content},body:JSON.stringify({code,fulfillment:method,items:items.map(line=>({product_id:line.id,quantity:line.quantity}))})});
      const data=await r.json().catch(()=>({}));if(!r.ok)throw new Error(data.error||'تعذر التحقق من الكوبون');return data;
    }
    async function revalidateCoupon(items,method){
      if(couponBusy)return;const coupon=appliedCoupon();if(!coupon)return;couponBusy=true;
      try{const data=await validateCoupon(coupon.code,items,method);saveCoupon({code:data.code,discount:data.discount,subtotal:data.subtotal});}
      catch(e){saveCoupon(null);const msg=$('#coupon-message');if(msg)msg.textContent=e.message;toast(e.message);}
      finally{couponBusy=false;paint();}
    }
    $('#coupon-apply')?.addEventListener('click',async()=>{
      const code=String($('#coupon-code')?.value||'').trim();const msg=$('#coupon-message');
      if(!code){if(msg)msg.textContent='أدخل رمز الكوبون أولاً';return}
      const items=cart();const method=$('input[name="fulfillment"]:checked')?.value||'pickup';
      try{const data=await validateCoupon(code,items,method);saveCoupon({code:data.code,discount:data.discount,subtotal:data.subtotal});if(msg)msg.textContent='تم تطبيق الكوبون: خصم '+money(data.discount);paint();}
      catch(e){saveCoupon(null);if(msg)msg.textContent=e.message;paint();}
    });
    $('#coupon-remove')?.addEventListener('click',()=>{saveCoupon(null);const msg=$('#coupon-message');if(msg)msg.textContent='تمت إزالة الكوبون';const input=$('#coupon-code');if(input)input.value='';paint();});
    $$('input[name="fulfillment"]').forEach(r=>r.addEventListener('change',paint));
    $('#checkout-form')?.addEventListener('submit',async e=>{
      e.preventDefault();const btn=$('#checkout-btn');const method=$('input[name="fulfillment"]:checked').value;
      const lines=cart();if(!lines.length)return;
      if((method==='delivery'&&!settings.delivery_enabled)||(method==='pickup'&&!settings.pickup_enabled)){toast('طريقة الاستلام المختارة غير متاحة حالياً');btn.disabled=false;btn.textContent='تأكيد الطلب';return}
      btn.disabled=true;btn.textContent='جارٍ تأكيد الطلب...';
      try{
        const r=await fetch('/api/orders',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':document.querySelector('meta[name="csrf-token"]')?.content},body:JSON.stringify({
          items:lines.map(line=>({product_id:line.id,quantity:line.quantity})),fulfillment:method,customer_name:$('#customer-name').value,phone:$('#customer-phone').value,address:$('#customer-address').value,notes:$('#order-notes').value,coupon_code:appliedCoupon()?.code||''
        })});const data=await r.json();if(!r.ok)throw new Error(data.error||'تعذر إنشاء الطلب');saveCoupon(null);save([]);window.location.href='/account/orders/'+data.id+'?created=1';
      }catch(err){toast(err.message);btn.disabled=false;btn.textContent='تأكيد الطلب'} 
    });
    paint();document.addEventListener('cart:changed',paint);
  }

  const detail=$('#product-detail');if(detail){const input=$('#detail-qty'),step=['kg','liter'].includes(detail.dataset.unit)?0.01:1;input.min=String(step);input.step=String(step);$('#detail-dec')?.addEventListener('click',()=>input.value=Math.max(step,Math.round((Number(input.value)-step+Number.EPSILON)*100)/100));$('#detail-inc')?.addEventListener('click',()=>input.value=Math.min(999,Math.round((Number(input.value)+step+Number.EPSILON)*100)/100));$('#detail-add')?.addEventListener('click',()=>add(detail.dataset.id,input.value))}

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
