// Procedural glass sphere. Draw from current microphone and playback energy only.
export function mountOrb(canvas, levels) {
  const c = canvas.getContext('2d');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let last = 0, amp = 0, force = true;
  const tau = Math.PI * 2;
  function paint(ms) {
    requestAnimationFrame(paint);
    const level = levels();
    const active = level !== null;
    if (!force && ms-last < (motion.matches ? 300 : active ? 40 : 85)) return;
    last = ms;
    if (document.hidden || (!force && motion.matches && !active && amp === 0)) return;
    force = false;
    amp = active ? amp*.67 + level*.33 : 0;
    const t = motion.matches ? 0 : ms * .00065;
    const pixel = Math.min(devicePixelRatio, 2);
    const w = Math.round(canvas.clientWidth*pixel), h = Math.round(canvas.clientHeight*pixel);
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    c.resetTransform();
    c.clearRect(0,0,w,h);
    const unit = Math.min(w/345,h/298);
    c.translate(w/2,h/2);
    c.scale(unit,unit);
    const radius = 96 + 1.6*Math.sin(t*2) + amp*7;
    const gradient = (g,colors) => {
      for(const [at,color] of colors) g.addColorStop(at,color);
      return g;
    };
    function disk(r, fill) {
      c.beginPath(); c.arc(0,0,r,0,tau); c.fillStyle=fill; c.fill();
    }
    function glow(x,y,r,color) {
      c.fillStyle=gradient(c.createRadialGradient(x,y,0,x,y,r),[[0,color],[1,color.slice(0,7)+'00']]);
      c.fillRect(x-r,y-r,r*2,r*2);
    }
    glow(0,12,146,'#9773ff57');
    for (const [r,opacity] of [[radius+10,.3],[radius+23,.14],[radius+39,.07]]) {
      c.beginPath(); c.arc(0,0,r,0,tau); c.lineWidth=.75; c.strokeStyle='rgba(143,127,252,'+opacity+')'; c.stroke();
    }
    c.save();
    c.scale(radius/100,radius/100);
    disk(100,gradient(c.createLinearGradient(-63,-92,60,86),[[0,'#c3e5ff'],[.24,'#939aff'],[.55,'#8274fc'],[.8,'#8a5df8'],[1,'#ebcaff']]));
    c.clip();
    glow(62,-26,112,'#efaeffee');
    glow(-69,21,109,'#4383fffa');
    glow(4,20,93,'#6541f5e0');
    // Smoothly intertwined silk ribbons with a rim of fine contour lines.
    for (let layer=0;layer<3;layer++){
      const offset = Math.sin(t*1.3+layer*2)*10;
      const grad = c.createLinearGradient(0,-75,0,97);
      gradient(grad,layer===0?[[0,'#faffffed'],[.6,'#bbd7ff1f'],[1,'#3c34ed5c']]:
        layer===1?[[0,'#fceaffce'],[.5,'#f2afff48'],[1,'#5127ec1c']]:
        [[0,'#4d50ff00'],[.4,'#dfb5ff36'],[1,'#ffdbffaf']]);
      for(let i=0;i<=29;i++) {
        const z=i/29;
        c.beginPath();
        const flip=layer===1?-1:1;
        c.moveTo(-110,flip*(-45+z*60)+layer*19);
        c.bezierCurveTo(-56,flip*(-102+z*50)+offset+layer*19,4,flip*(82-116*z)+offset+layer*23,112,flip*(-42+z*67)+layer*14);
        if(i===0){ c.lineTo(111,110);c.lineTo(-110,110);c.fillStyle=grad;c.fill(); }
        else {c.strokeStyle='rgba(255,255,255,'+(0.27*(1-z)**2)+')';c.lineWidth=.65;c.stroke();}
      }
    }
    glow(-44,-91,96,'#e7fcffe8');
    glow(75,68,83,'#ffcbfed9');
    glow(-66,76,62,'#8fe6ffba');
    disk(100,gradient(c.createRadialGradient(0,0,67,0,0,100),[[0,'#ffffff00'],[.73,'#ffffff12'],[.94,'#ffffff52'],[1,'#ffffffcf']]));
    c.restore();
    c.lineCap='round'; c.lineWidth=5.2; c.strokeStyle='white';
    c.shadowColor='#6241d471';c.shadowBlur=6*unit;
    const bars=[7,15,26,14,37,51,23,35,18,12,6];
    bars.forEach((b,i)=>{
      const l=b*(.83+.1*Math.sin(t*3+i*1.4))+amp*(10+30*Math.abs(Math.sin(i*2+t*13)));
      const x=(i-5)*9;
      c.beginPath();c.moveTo(x,-l/2);c.lineTo(x,l/2);c.stroke();
    });
    c.shadowBlur=0;
  }
  new ResizeObserver(()=>{force=true;}).observe(canvas);
  requestAnimationFrame(paint);
}
